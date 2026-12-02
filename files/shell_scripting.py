import json
import os
import tempfile
import threading
import uuid
from pathlib import Path

from flask import Blueprint, jsonify, render_template, request, session

import files.ansible as ansible


shell_scripting_bp = Blueprint("shell_scripting_lab", __name__)

BASE_DIR = Path(__file__).resolve().parent.parent

SHELL_SCRIPTING_DOCUMENTS_DIR = BASE_DIR / "documents" / "shell_scripting"
SHELL_SCRIPTING_PROGRESS_DIR = BASE_DIR / "instance" / "progress"

SHELL_SCRIPTING_PROGRESS_LOCK = threading.RLock()

ALLOWED_DOCUMENT_EXTENSIONS = {".html", ".htm", ".md", ".txt"}

SHELL_SCRIPTING_CATEGORIES = {
    "beginner": "Beginner",
    "intermediate": "Intermediate",
    "internediate": "Intermediate",
    "advanced": "Advanced",
}

SHELL_SCRIPTING_CONTAINER = "shell-scripting-server"
SHELL_SCRIPTING_NETWORK = "shell-scripting-lab-network"

ansible.NETWORKS["shell_scripting"] = SHELL_SCRIPTING_NETWORK
ansible.LABS["shell_scripting"] = {
    "hosts": [SHELL_SCRIPTING_CONTAINER],
    "network": SHELL_SCRIPTING_NETWORK,
    "title": "Shell Scripting Lab",
    "description": "Shell scripting hands-on practice environment",
}


def shell_scripting_creation_script(ctx):
    header = (
        f"NETWORK={ctx.network}\n"
        f"NAME={ctx.name(SHELL_SCRIPTING_CONTAINER)}\n"
    )

    return header + r"""set -Eeuo pipefail

command -v docker >/dev/null 2>&1 || {
    echo "Docker is not installed on the remote VM." >&2
    exit 127
}

docker network inspect "$NETWORK" >/dev/null 2>&1 || \
    docker network create "$NETWORK" >/dev/null

if ! docker image inspect ubuntu:24.04 >/dev/null 2>&1; then
    docker pull ubuntu:24.04 >/dev/null
fi

if ! docker container inspect "$NAME" >/dev/null 2>&1; then
    docker run -d \
        --name "$NAME" \
        --hostname shell-scripting-server \
        --network "$NETWORK" \
        --network-alias shell-scripting-server \
        --restart unless-stopped \
        ubuntu:24.04 sleep infinity >/dev/null
else
    docker network connect "$NETWORK" "$NAME" >/dev/null 2>&1 || true
fi

docker start "$NAME" >/dev/null

running=$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null || true)

[ "$running" = true ] || {
    echo "Shell scripting container did not start." >&2
    exit 1
}

echo "Shell scripting container is running."
"""


def shell_scripting_post_setup(ctx):
    header = f"NAME={ctx.name(SHELL_SCRIPTING_CONTAINER)}\n"

    script = header + r"""set -Eeuo pipefail

docker exec -d "$NAME" bash -lc '
    export DEBIAN_FRONTEND=noninteractive

    if command -v jq >/dev/null 2>&1 &&
       command -v vim >/dev/null 2>&1 &&
       command -v ping >/dev/null 2>&1; then
        exit 0
    fi

    apt-get update -qq

    apt-get install -y -qq \
        bash \
        coreutils \
        findutils \
        grep \
        sed \
        gawk \
        curl \
        wget \
        vim \
        nano \
        less \
        procps \
        iproute2 \
        iputils-ping \
        dnsutils \
        net-tools \
        tar \
        gzip \
        unzip \
        jq
'

echo "Shell scripting container is ready. Package installation is running in the background."
"""

    return ansible.run_remote_script(script, timeout=30)


def normalize_category(folder_name):
    return SHELL_SCRIPTING_CATEGORIES.get(
        str(folder_name).strip().lower()
    )


def get_shell_scripting_documents():
    documents = []

    if not SHELL_SCRIPTING_DOCUMENTS_DIR.is_dir():
        return documents

    category_order = {
        "Beginner": 0,
        "Intermediate": 1,
        "Advanced": 2,
    }

    for file_path in SHELL_SCRIPTING_DOCUMENTS_DIR.rglob("*"):
        if not file_path.is_file():
            continue

        if file_path.suffix.lower() not in ALLOWED_DOCUMENT_EXTENSIONS:
            continue

        relative_path = file_path.relative_to(
            SHELL_SCRIPTING_DOCUMENTS_DIR
        )

        if len(relative_path.parts) < 2:
            continue

        category = normalize_category(relative_path.parts[0])

        if not category:
            continue

        try:
            content = file_path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue

        documents.append({
            "name": relative_path.as_posix(),
            "title": (
                file_path.stem
                .replace("_", " ")
                .replace("-", " ")
                .title()
            ),
            "category": category,
            "content": content,
        })

    documents.sort(
        key=lambda doc: (
            category_order.get(doc["category"], 99),
            doc["name"].lower(),
        )
    )

    return documents


def get_shell_scripting_user():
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


def get_shell_scripting_progress_file(username):
    filename = f"{str(username).encode('utf-8').hex()}.json"
    return SHELL_SCRIPTING_PROGRESS_DIR / filename


def read_shell_scripting_completed_documents(username):
    progress_file = get_shell_scripting_progress_file(username)

    if not progress_file.is_file():
        return []

    try:
        data = json.loads(progress_file.read_text(encoding="utf-8"))
        completed = data.get("completed", [])

        if not isinstance(completed, list):
            return []

        return completed

    except (OSError, json.JSONDecodeError, AttributeError):
        return []


def save_shell_scripting_completed_documents(username, completed):
    SHELL_SCRIPTING_PROGRESS_DIR.mkdir(
        parents=True,
        exist_ok=True,
    )

    progress_file = get_shell_scripting_progress_file(username)
    payload = {"completed": completed}
    temporary_file = None

    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=SHELL_SCRIPTING_PROGRESS_DIR,
            delete=False,
            suffix=".tmp",
        ) as file:
            json.dump(payload, file, indent=2)
            temporary_file = file.name

        os.replace(temporary_file, progress_file)

    finally:
        if temporary_file and os.path.exists(temporary_file):
            os.remove(temporary_file)


def build_shell_scripting_progress(username):
    documents = get_shell_scripting_documents()

    with SHELL_SCRIPTING_PROGRESS_LOCK:
        completed_names = read_shell_scripting_completed_documents(
            username
        )

    document_names = [doc["name"] for doc in documents]

    completed_names = [
        name for name in completed_names
        if name in document_names
    ]

    completed_set = set(completed_names)

    current_document = next(
        (
            doc["name"]
            for doc in documents
            if doc["name"] not in completed_set
        ),
        None,
    )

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


ansible.register_lab(
    "shell_scripting",
    shell_scripting_creation_script,
    post_setup=shell_scripting_post_setup,
)


@shell_scripting_bp.route("/shell-scripting")
def shell_scripting_page():
    return ansible.render_lab_template(
        "shell_scripting.html",
        "shell_scripting",
    )


@shell_scripting_bp.route("/shell-scripting/document")
def shell_scripting_document_page():
    return render_template(
        "document.html",
        host_ip=ansible.VM_HOST_IP,
        labs=ansible.LABS,
        LABS=ansible.LABS,
        networks=ansible.NETWORKS,
        current_lab="shell_scripting",
        slug="shell_scripting",
    )


@shell_scripting_bp.get("/api/shell_scripting/documents")
def shell_scripting_documents():
    try:
        return jsonify({
            "success": True,
            "documents": get_shell_scripting_documents(),
        })
    except Exception as exc:
        return jsonify({
            "success": False,
            "error": str(exc),
        }), 500


@shell_scripting_bp.get("/api/shell_scripting/progress")
def shell_scripting_progress():
    username = get_shell_scripting_user()

    if not username:
        return jsonify({
            "success": False,
            "error": "User session not found. Please log in again.",
        }), 401

    try:
        return jsonify(build_shell_scripting_progress(username))
    except Exception as exc:
        return jsonify({
            "success": False,
            "error": str(exc),
        }), 500


@shell_scripting_bp.post("/api/shell_scripting/progress/complete")
def shell_scripting_progress_complete():
    username = get_shell_scripting_user()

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

        documents = get_shell_scripting_documents()
        document_names = [doc["name"] for doc in documents]

        if requested_name not in document_names:
            return jsonify({
                "success": False,
                "error": "Invalid document.",
            }), 404

        with SHELL_SCRIPTING_PROGRESS_LOCK:
            completed = read_shell_scripting_completed_documents(
                username
            )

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
                return jsonify(
                    build_shell_scripting_progress(username)
                )

            if requested_name != current_document:
                return jsonify({
                    "success": False,
                    "error": (
                        "Complete the current document before proceeding."
                    ),
                }), 403

            completed.append(requested_name)

            save_shell_scripting_completed_documents(
                username,
                completed,
            )

        return jsonify(build_shell_scripting_progress(username))

    except Exception as exc:
        return jsonify({
            "success": False,
            "error": str(exc),
        }), 500


@shell_scripting_bp.post("/api/shell_scripting/progress/reset")
def shell_scripting_progress_reset():
    username = get_shell_scripting_user()

    if not username:
        return jsonify({
            "success": False,
            "error": "User session not found. Please log in again.",
        }), 401

    try:
        with SHELL_SCRIPTING_PROGRESS_LOCK:
            save_shell_scripting_completed_documents(username, [])

        return jsonify(build_shell_scripting_progress(username))

    except Exception as exc:
        return jsonify({
            "success": False,
            "error": str(exc),
        }), 500


@shell_scripting_bp.get("/api/shell_scripting/status")
def shell_scripting_status():
    try:
        return jsonify(ansible.lab_status("shell_scripting"))
    except Exception as exc:
        return jsonify({
            "success": False,
            "error": str(exc),
        }), 500


@shell_scripting_bp.post("/api/shell_scripting/create")
def shell_scripting_create():
    return ansible.start_lab_creation("shell_scripting")


@shell_scripting_bp.post("/api/shell_scripting/stop")
def shell_scripting_stop():
    return ansible.stop_lab("shell_scripting")


@shell_scripting_bp.post("/api/shell_scripting/destroy")
def shell_scripting_destroy():
    return ansible.destroy_lab_route_for("shell_scripting")


@shell_scripting_bp.post(
    "/api/shell_scripting/containers/<container>/start"
)
def shell_scripting_container_start(container):
    if container != SHELL_SCRIPTING_CONTAINER:
        return jsonify({
            "success": False,
            "error": "Invalid Shell Scripting host.",
        }), 404

    return ansible.container_action(
        "shell_scripting",
        container,
        "start",
    )


@shell_scripting_bp.post(
    "/api/shell_scripting/containers/<container>/stop"
)
def shell_scripting_container_stop(container):
    if container != SHELL_SCRIPTING_CONTAINER:
        return jsonify({
            "success": False,
            "error": "Invalid Shell Scripting host.",
        }), 404

    return ansible.container_action(
        "shell_scripting",
        container,
        "stop",
    )


@shell_scripting_bp.delete(
    "/api/shell_scripting/containers/<container>"
)
def shell_scripting_container_delete(container):
    if container != SHELL_SCRIPTING_CONTAINER:
        return jsonify({
            "success": False,
            "error": "Invalid Shell Scripting host.",
        }), 404

    return ansible.container_action(
        "shell_scripting",
        container,
        "delete",
    )

def valid_feedback_document(lab, name):
    if not isinstance(name, str) or not name:
        return False

    if lab == "shell_scripting":
        if name != Path(name).name:
            return False

        document_path = (
            Path(__file__).resolve().parent.parent
            / "documents"
            / "shell_scripting"
            / name
        )

        return (
            document_path.is_file()
            and document_path.suffix.lower()
            in {".html", ".htm", ".md", ".txt"}
        )

    if lab not in LABS:
        return False

    normalized = name.replace("\\", "/")

    if normalized != name or not normalized.startswith(lab + "/"):
        return False

    return normalized in document_names()

@shell_scripting_bp.post("/api/shell_scripting/terminal/open")
def shell_scripting_terminal_open():
    payload = request.get_json(silent=True) or {}
    container = payload.get("container", "")

    if container != "shell-scripting-server":
        return jsonify({
            "success": False,
            "error": "Invalid Shell Scripting container.",
        }), 400

    uid = ansible.current_uid()
    real_name = ansible.LabContext(
        "shell_scripting", uid
    ).name(container)

    check = ansible.remote_exec(
        "sudo -n docker inspect -f '{{.State.Running}}' "
        + ansible.shlex.quote(real_name)
        + " 2>/dev/null",
        timeout=20,
    )

    if not check["success"] or check["stdout"].strip() != "true":
        return jsonify({
            "success": False,
            "error": "Shell Scripting container is not running.",
        }), 409

    client = ansible.ssh_connect()

    try:
        channel = client.get_transport().open_session()
        channel.get_pty(term="xterm-256color", width=120, height=30)
        channel.exec_command(
            "sudo -n docker exec -it "
            + ansible.shlex.quote(real_name)
            + " bash"
        )
    except Exception:
        client.close()
        raise

    session_id = str(uuid.uuid4())

    with ansible.terminal_lock:
        ansible.terminal_sessions[session_id] = {
            "uid": uid,
            "lab": "shell_scripting",
            "container": container,
            "client": client,
            "channel": channel,
        }

    return jsonify({
        "success": True,
        "session_id": session_id,
    })



ansible.app.register_blueprint(shell_scripting_bp)
