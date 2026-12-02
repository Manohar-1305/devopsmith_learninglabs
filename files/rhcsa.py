
import json
import os
import tempfile
import threading
from pathlib import Path

from flask import (
    Blueprint,
    jsonify,
    render_template,
    request,
    session,
)

import files.ansible as ansible
ansible.NETWORKS.setdefault("rhcsa", "rhcsa-lab-network")


rhcsa_bp = Blueprint("rhcsa_lab", __name__)

BASE_DIR = Path(__file__).resolve().parent.parent

RHCSA_DOCUMENTS_DIR = BASE_DIR / "documents" / "rhcsa"

RHCSA_PROGRESS_DIR = BASE_DIR / "instance" / "progress"

RHCSA_PROGRESS_LOCK = threading.Lock()

ALLOWED_DOCUMENT_EXTENSIONS = {
    ".html",
    ".htm",
    ".md",
    ".txt",
}


def rhcsa_creation_script(ctx):
    header = (
        f"NETWORK={ctx.network}\n"
        f"NAME={ctx.name('rhcsa-server')}\n"
    )

    return header + r"""set -Eeuo pipefail

command -v docker >/dev/null 2>&1 || {
    echo "Docker is not installed on the remote VM." >&2
    exit 127
}

docker network inspect "$NETWORK" >/dev/null 2>&1 || \
    docker network create "$NETWORK" >/dev/null

if ! docker image inspect rockylinux:9 >/dev/null 2>&1; then
    docker pull rockylinux:9 >/dev/null
fi

if ! docker container inspect "$NAME" >/dev/null 2>&1; then
    docker run -d \
        --name "$NAME" \
        --hostname rhcsa-server \
        --network "$NETWORK" \
        --network-alias rhcsa-server \
        --restart unless-stopped \
        rockylinux:9 sleep infinity >/dev/null
else
    docker network connect "$NETWORK" "$NAME" >/dev/null 2>&1 || true
fi

docker start "$NAME" >/dev/null

running=$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null || true)

[ "$running" = true ] || {
    echo "RHCSA container did not start." >&2
    exit 1
}

echo "RHCSA container is running."
"""


def rhcsa_post_setup(ctx):
    header = f"NAME={ctx.name('rhcsa-server')}\n"

    script = header + r"""set -Eeuo pipefail

docker exec -d "$NAME" bash -lc '
    export LANG=C
    export LC_ALL=C

    if command -v vim >/dev/null 2>&1 &&
       command -v ip >/dev/null 2>&1 &&
       command -v firewall-cmd >/dev/null 2>&1; then
        exit 0
    fi

    dnf install -y \
        bash-completion \
        bind-utils \
        chrony \
        cronie \
        curl \
        findutils \
        firewalld \
        git \
        gzip \
        iproute \
        iputils \
        less \
        lsof \
        man-db \
        man-pages \
        nano \
        net-tools \
        nfs-utils \
        passwd \
        procps-ng \
        rsync \
        sed \
        tar \
        tcpdump \
        traceroute \
        unzip \
        util-linux \
        vim-enhanced \
        wget \
        which \
        xfsprogs \
        zip
'

echo "RHCSA container is ready. Package installation is running in the background."
"""

    return ansible.run_remote_script(script, timeout=30)


def get_rhcsa_documents():
    documents = []

    if not RHCSA_DOCUMENTS_DIR.is_dir():
        return documents

    for file_path in sorted(
        RHCSA_DOCUMENTS_DIR.rglob("*"),
        key=lambda path: str(path).lower(),
    ):
        if not file_path.is_file():
            continue

        if file_path.suffix.lower() not in ALLOWED_DOCUMENT_EXTENSIONS:
            continue

        try:
            content = file_path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue

        relative_name = (
            file_path.relative_to(BASE_DIR / "documents")
            .as_posix()
        )

        relative_parts = file_path.relative_to(
            RHCSA_DOCUMENTS_DIR
        ).parts

        category = (
            relative_parts[0].strip().lower()
            if len(relative_parts) >= 2
            else "general"
        )

        documents.append({
            "name": relative_name,
            "title": file_path.stem.replace(
                "_", " "
            ).replace("-", " ").title(),
            "category": category,
            "content": content,
        })

    return documents


def get_rhcsa_user():
    username = session.get("username") or session.get("user")

    if isinstance(username, dict):
        username = (
            username.get("username")
            or username.get("email")
            or username.get("id")
        )

    if username is None:
        return None

    username = str(username).strip()

    return username or None


def get_rhcsa_progress_file(username):
    safe_username = str(username)
    filename = f"{safe_username.encode('utf-8').hex()}.json"
    return RHCSA_PROGRESS_DIR / filename


def read_rhcsa_completed_documents(username):
    progress_file = get_rhcsa_progress_file(username)

    if not progress_file.is_file():
        return []

    try:
        data = json.loads(
            progress_file.read_text(encoding="utf-8")
        )

        completed = data.get("completed", [])

        if not isinstance(completed, list):
            return []

        return completed

    except (OSError, json.JSONDecodeError, AttributeError):
        return []


def save_rhcsa_completed_documents(username, completed):
    RHCSA_PROGRESS_DIR.mkdir(parents=True, exist_ok=True)

    progress_file = get_rhcsa_progress_file(username)

    payload = {
        "completed": completed,
    }

    temporary_file = None

    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=RHCSA_PROGRESS_DIR,
            delete=False,
            suffix=".tmp",
        ) as file:
            json.dump(payload, file, indent=2)
            temporary_file = file.name

        os.replace(temporary_file, progress_file)

    finally:
        if temporary_file and os.path.exists(temporary_file):
            os.remove(temporary_file)


def build_rhcsa_progress(username):
    documents = get_rhcsa_documents()

    with RHCSA_PROGRESS_LOCK:
        completed_names = read_rhcsa_completed_documents(username)

    document_names = [
        doc["name"] for doc in documents
    ]

    completed_names = [
        name for name in completed_names
        if name in document_names
    ]

    completed_set = set(completed_names)

    current_document = None

    for doc in documents:
        if doc["name"] not in completed_set:
            current_document = doc["name"]
            break

    progress_documents = []

    for doc in documents:
        if doc["name"] in completed_set:
            status = "completed"
        elif doc["name"] == current_document:
            status = "current"
        else:
            status = "locked"

        progress_documents.append({
            "name": doc["name"],
            "title": doc["title"],
            "category": doc["category"],
            "status": status,
            "has_check": False,
        })

    total = len(documents)
    completed_count = len(completed_set)

    percent = (
        round((completed_count / total) * 100)
        if total
        else 0
    )

    return {
        "success": True,
        "documents": progress_documents,
        "current": current_document,
        "completed": completed_count,
        "total": total,
        "percent": percent,
        "complete": total > 0 and completed_count == total,
    }


ansible.LABS.setdefault(
    "rhcsa",
    {
        "hosts": ["rhcsa-server"],
        "network": ansible.NETWORKS["rhcsa"],
        "title": "RHCSA Practice",
        "description": "Red Hat Enterprise Linux administration practice environment",
    },
)

ansible.NETWORKS.setdefault("rhcsa", "rhcsa-lab-network")

ansible.LABS.setdefault(
    "rhcsa",
    {
        "title": "RHCSA",
        "description": "RHCSA Practice Lab",
        "hosts": ["rhcsa-server"],
        "network": "rhcsa-lab-network",
    },
)

ansible.register_lab(
    "rhcsa",
    rhcsa_creation_script,
    post_setup=rhcsa_post_setup,
)


@rhcsa_bp.route("/rhcsa")
def rhcsa_page():
    return render_template(
        "rhcsa.html",
        host_ip=ansible.VM_HOST_IP,
        labs=ansible.LABS,
        LABS=ansible.LABS,
        networks=ansible.NETWORKS,
        current_lab="rhcsa",
        slug="rhcsa",
        lab=ansible.LABS["rhcsa"],
    )


@rhcsa_bp.get("/api/rhcsa/documents")
def rhcsa_documents():
    try:
        return jsonify({
            "success": True,
            "documents": get_rhcsa_documents(),
        })

    except Exception as exc:
        return jsonify({
            "success": False,
            "error": str(exc),
        }), 500


@rhcsa_bp.get("/api/rhcsa/progress")
def rhcsa_progress():
    username = get_rhcsa_user()

    if not username:
        return jsonify({
            "success": False,
            "error": "User session not found. Please log in again.",
        }), 401

    try:
        return jsonify(build_rhcsa_progress(username))

    except Exception as exc:
        return jsonify({
            "success": False,
            "error": str(exc),
        }), 500


@rhcsa_bp.post("/api/rhcsa/progress/complete")
def rhcsa_progress_complete():
    username = get_rhcsa_user()

    if not username:
        return jsonify({
            "success": False,
            "error": "User session not found. Please log in again.",
        }), 401

    try:
        payload = request.get_json(silent=True) or {}
        requested_name = payload.get("name")

        if not requested_name:
            return jsonify({
                "success": False,
                "error": "Document name is required.",
            }), 400

        documents = get_rhcsa_documents()
        document_names = [
            doc["name"] for doc in documents
        ]

        if requested_name not in document_names:
            return jsonify({
                "success": False,
                "error": "Invalid document.",
            }), 404

        with RHCSA_PROGRESS_LOCK:
            completed = read_rhcsa_completed_documents(username)

            completed = [
                name for name in completed
                if name in document_names
            ]

            current_document = next(
                (
                    name for name in document_names
                    if name not in completed
                ),
                None,
            )

            if current_document is None:
                already_complete = True

            elif requested_name != current_document:
                return jsonify({
                    "success": False,
                    "error": "Complete the current document before proceeding.",
                }), 403

            else:
                already_complete = False
                completed.append(requested_name)

                save_rhcsa_completed_documents(
                    username,
                    completed,
                )

        return jsonify(build_rhcsa_progress(username))

    except Exception as exc:
        return jsonify({
            "success": False,
            "error": str(exc),
        }), 500


@rhcsa_bp.post("/api/rhcsa/progress/reset")
def rhcsa_progress_reset():
    username = get_rhcsa_user()

    if not username:
        return jsonify({
            "success": False,
            "error": "User session not found. Please log in again.",
        }), 401

    try:
        with RHCSA_PROGRESS_LOCK:
            save_rhcsa_completed_documents(username, [])

        return jsonify(build_rhcsa_progress(username))

    except Exception as exc:
        return jsonify({
            "success": False,
            "error": str(exc),
        }), 500


@rhcsa_bp.get("/api/rhcsa/status")
def rhcsa_status():
    try:
        return jsonify(ansible.lab_status("rhcsa"))

    except Exception as exc:
        return jsonify({
            "success": False,
            "error": str(exc),
        }), 500


@rhcsa_bp.post("/api/rhcsa/create")
def rhcsa_create():
    return ansible.start_lab_creation("rhcsa")


@rhcsa_bp.post("/api/rhcsa/stop")
def rhcsa_stop():
    return ansible.stop_lab("rhcsa")


@rhcsa_bp.post("/api/rhcsa/destroy")
def rhcsa_destroy():
    return ansible.destroy_lab_route_for("rhcsa")


@rhcsa_bp.post("/api/rhcsa/containers/<container>/start")
def rhcsa_container_start(container):
    if container != "rhcsa-server":
        return jsonify({
            "success": False,
            "error": "Invalid RHCSA host.",
        }), 404

    return ansible.container_action(
        "rhcsa",
        container,
        "start",
    )


@rhcsa_bp.post("/api/rhcsa/containers/<container>/stop")
def rhcsa_container_stop(container):
    if container != "rhcsa-server":
        return jsonify({
            "success": False,
            "error": "Invalid RHCSA host.",
        }), 404

    return ansible.container_action(
        "rhcsa",
        container,
        "stop",
    )


@rhcsa_bp.delete("/api/rhcsa/containers/<container>")
def rhcsa_container_delete(container):
    if container != "rhcsa-server":
        return jsonify({
            "success": False,
            "error": "Invalid RHCSA host.",
        }), 404

    return ansible.container_action(
        "rhcsa",
        container,
        "delete",
    )


@rhcsa_bp.post("/api/rhcsa/terminal/open")
def rhcsa_terminal_open():
    return ansible.terminal_open_for_lab("rhcsa")


ansible.app.register_blueprint(rhcsa_bp)
