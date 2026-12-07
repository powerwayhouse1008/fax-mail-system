"""Windows desktop fax agent: polls the web app and submits jobs locally."""
import base64
import json
import os
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
import urllib.error

import win32com.client
import win32api


CONFIG_PATH = os.path.join(os.getenv("APPDATA", "."), "FaxMailAgent", "config.json")
LOG_PATH = os.path.join(os.getenv("LOCALAPPDATA", "."), "FaxMailAgent", "agent.log")


def log(*items):
    os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} " + " ".join(str(item) for item in items)
    try:
        print(line, flush=True)
    except UnicodeEncodeError:
        print(line.encode("ascii", "backslashreplace").decode("ascii"), flush=True)
    with open(LOG_PATH, "a", encoding="utf-8") as output:
        output.write(line + "\n")


def uses_supabase(config):
    return bool(config.get("supabase_url") and config.get("supabase_anon_key"))


def supabase_rpc(config, function, params):
    """Call a Supabase RPC directly, so polling never touches Vercel."""
    url = config["supabase_url"].rstrip("/") + "/rest/v1/rpc/" + function
    key = config["supabase_anon_key"]
    req = urllib.request.Request(url, data=json.dumps(params).encode(), method="POST", headers={
        "apikey": key,
        "Authorization": "Bearer " + key,
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            body = response.read()
            return json.loads(body) if body.strip() else None
    except urllib.error.HTTPError as error:
        detail = error.read(500).decode("utf-8", "replace").replace("\r", " ").replace("\n", " ")
        raise ServerError(error.code, detail) from error


def fetch_job(config):
    if uses_supabase(config):
        rows = supabase_rpc(config, "desktop_fax_claim_job", {
            "p_agent_key": config["agent_key"], "p_agent_id": config["agent_id"],
        })
        return rows[0] if rows else None
    result = request(config)
    return result["job"] if result else None


def report_job(config, job_id, status, error=None):
    if uses_supabase(config):
        supabase_rpc(config, "desktop_fax_complete_job", {
            "p_agent_key": config["agent_key"], "p_job_id": job_id,
            "p_status": status, "p_error": error,
        })
        return
    payload = {"id": job_id, "status": status}
    if error is not None:
        payload["error"] = error
    request(config, "PATCH", payload)


def request(config, method="GET", payload=None):
    """Legacy path through the Vercel API (used when Supabase is not configured)."""
    url = config["server_url"].rstrip("/") + "/api/desktop-fax/jobs"
    if method == "GET":
        url += "?agentId=" + urllib.parse.quote(config["agent_id"])
    data = json.dumps(payload).encode() if payload else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": "Bearer " + config["agent_key"],
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            return None if response.status == 204 else json.load(response)
    except urllib.error.HTTPError as error:
        if error.code == 204:
            return None
        detail = error.read(500).decode("utf-8", "replace").replace("\r", " ").replace("\n", " ")
        raise ServerError(error.code, detail) from error


class ServerError(RuntimeError):
    def __init__(self, code, detail):
        super().__init__(f"Server returned HTTP {code}: {detail}")
        self.code = code
        # Vercel appends a per-request id (e.g. "kix1::abcde-123..."); drop it
        # so repeated identical failures can be recognised and logged once.
        self.summary = f"HTTP {code}: " + " ".join(
            part for part in detail.split() if "::" not in part
        )


def materialize(job):
    name = os.path.basename(job.get("document_name") or "fax-document.pdf")
    encoded = job.get("document_base64")
    if encoded:
        raw = base64.b64decode(encoded, validate=True)
        if not raw.startswith(b"%PDF"):
            raise RuntimeError("Queued document is not a PDF")
        short_id = str(job.get("id") or "job").replace("-", "")[:8]
        path = os.path.join(tempfile.gettempdir(), f"fax-{short_id}.pdf")
        with open(path, "wb") as output:
            output.write(raw)
        return path
    url = job.get("document_url")
    if not url:
        raise RuntimeError("Queued fax has no document")
    suffix = os.path.splitext(name or urllib.parse.urlparse(url).path)[1] or ".bin"
    short_id = str(job.get("id") or "job").replace("-", "")[:8]
    path = os.path.join(tempfile.gettempdir(), f"fax-{short_id}{suffix}")
    urllib.request.urlretrieve(url, path)
    return path


def send_windows_fax(job, config):
    """Use Windows Fax and Scan (fax modem/server); recipient number is automatic."""
    server = win32com.client.Dispatch("FaxComEx.FaxServer")
    server.Connect(config.get("fax_server", ""))
    document = win32com.client.Dispatch("FaxComEx.FaxDocument")
    document.Body = materialize(job)
    document.DocumentName = job.get("subject") or "Fax Mail System"
    document.Recipients.Add(job["fax_number"], "")
    document.ConnectedSubmit(server)
    server.Disconnect()


def click_when_enabled(button, timeout):
    """Click a wizard button once it is enabled.

    The SHARP dialogs keep buttons disabled while they render (e.g. the
    プレビュー page draws the fax image first); clicking too early raises
    UIA_E_ELEMENTNOTENABLED (0x80040200 / -2147220992).
    """
    deadline = time.time() + timeout
    last_error = None
    while time.time() < deadline:
        try:
            button.wait("visible enabled", timeout=max(1, deadline - time.time()))
            try:
                button.click()
            except Exception:
                button.click_input()
            return
        except Exception as error:
            last_error = error
            time.sleep(1)
    raise RuntimeError(f"Button not clickable within {timeout}s: {last_error}")


def send_sharp_pcfax(job, config):
    """Print one PDF and fill the SHARP PC-Fax recipient dialog."""
    from pywinauto import Desktop

    path = materialize(job)
    viewer = config.get("pdf_viewer", "")
    printer = config["printer_name"]
    if viewer and os.path.isfile(viewer):
        subprocess.Popen([viewer, "-print-to", printer, path], close_fds=True)
    else:
        win32api.ShellExecute(0, "printto", path, f'"{printer}"', ".", 0)
    timeout = config.get("dialog_timeout_seconds", 60)
    desktop = Desktop(backend="uia")
    recipient = desktop.window(title_re=config.get("recipient_window", ".*相手先の選択.*"))
    recipient.wait("visible", timeout=timeout)
    recipient.child_window(title="Fax番号(F):", control_type="RadioButton").click()
    recipient.child_window(control_type="Edit", found_index=1).set_edit_text(job["fax_number"])
    click_when_enabled(recipient.child_window(title="追加(A)", control_type="Button"), timeout)
    click_when_enabled(recipient.child_window(title="次へ(N) >", control_type="Button"), timeout)

    cover = desktop.window(title="送付状の選択")
    cover.wait("visible", timeout=timeout)
    click_when_enabled(cover.child_window(title="次へ(N) >", control_type="Button"), timeout)

    settings = desktop.window(title="ジョブの設定")
    settings.wait("visible", timeout=timeout)
    short_id = str(job.get("id") or "job").replace("-", "")[:8]
    settings.child_window(title="ジョブ名(J)", control_type="Edit").set_edit_text(f"fax-{short_id}.pdf")
    click_when_enabled(settings.child_window(title="次へ(N) >", control_type="Button"), timeout)

    preview = desktop.window(title="プレビュー")
    preview.wait("visible", timeout=timeout)
    click_when_enabled(preview.child_window(title="完了", control_type="Button"), timeout)
    preview.wait_not("visible", timeout=timeout)


def seconds_until_quiet_end(config, now=None):
    """Return seconds left in the nightly quiet window (local PC time), or 0."""
    start = int(config.get("quiet_start_hour", 0)) % 24
    end = int(config.get("quiet_end_hour", 7)) % 24
    if start == end:
        return 0
    now = now or time.localtime()
    minute_of_day = now.tm_hour * 60 + now.tm_min
    start_min, end_min = start * 60, end * 60
    in_quiet = (start_min <= minute_of_day < end_min) if start < end else (minute_of_day >= start_min or minute_of_day < end_min)
    if not in_quiet:
        return 0
    remaining = (end_min - minute_of_day) % (24 * 60)
    return remaining * 60 - now.tm_sec


def run():
    with open(CONFIG_PATH, encoding="utf-8") as file:
        config = json.load(file)
    backend = "supabase" if uses_supabase(config) else "server"
    log(f"Fax Mail Agent started: {config['agent_id']} / {config['mode']} / {backend}")
    # Adaptive polling: every poll is one Vercel function invocation, so poll
    # fast only right after a job and back off while the queue is empty.
    min_wait = max(5, int(config.get("poll_seconds", 5)))
    max_wait = max(min_wait, int(config.get("max_poll_seconds", 60)))
    # When the deployment is disabled/unpaid (402) or blocked (403/404), every
    # retry is wasted, so wait much longer and log the same error only once.
    disabled_wait = max(max_wait, int(config.get("disabled_poll_seconds", 900)))
    wait = min_wait
    sleeping = False
    last_error = None
    while True:
        # Nightly quiet hours: no polling and no faxing. Jobs queued during the
        # night stay pending and are sent when the window ends.
        quiet = seconds_until_quiet_end(config)
        if quiet > 0:
            if not sleeping:
                log(f"Quiet hours: paused until {int(config.get('quiet_end_hour', 7)):02d}:00")
                sleeping = True
            # Sleep in short chunks so a PC suspend/resume or clock change
            # cannot make the agent oversleep past the end of the window.
            time.sleep(min(quiet, 600))
            wait = min_wait
            continue
        if sleeping:
            log("Quiet hours ended: resuming")
            sleeping = False
        try:
            job = fetch_job(config)
            if last_error:
                log("Server reachable again")
                last_error = None
            wait = min_wait if job else min(max_wait, wait * 2)
            if job:
                try:
                    sender = send_windows_fax if config["mode"] == "windows_fax" else send_sharp_pcfax
                    sender(job, config)
                    report_job(config, job["id"], "sent")
                    log("Submitted", job["id"], job["fax_number"])
                except Exception as error:
                    report_job(config, job["id"], "failed", str(error))
                    log("Failed", job["id"], error)
        except Exception as error:
            summary = getattr(error, "summary", str(error))
            if getattr(error, "code", None) in (402, 403, 404):
                wait = disabled_wait
                if summary != last_error:
                    log("Poll error:", error)
                    log(f"Server unavailable; retrying every {disabled_wait // 60} min "
                        "(check the agent key / Supabase or Vercel project)")
            else:
                wait = max_wait
                if summary != last_error:
                    log("Poll error:", error)
            last_error = summary
        time.sleep(wait)


if __name__ == "__main__":
    run()
