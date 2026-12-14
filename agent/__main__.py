"""Entry point: python -m agent"""
import logging
import logging.handlers
import socket
import sys

import psutil

from .config import DATA_DIR, config


def main() -> None:
    handler = logging.handlers.RotatingFileHandler(DATA_DIR / "agent.log", maxBytes=1_000_000, backupCount=2,
                                                   encoding="utf-8")
    logging.basicConfig(level=logging.INFO, handlers=[handler, logging.StreamHandler(sys.stdout)]
                        if sys.stdout else [handler],
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
    log = logging.getLogger("hemo")

    # Single instance: bail out if the port is taken (agent already running)
    with socket.socket() as s:
        if s.connect_ex(("127.0.0.1", config["port"])) == 0:
            log.info("HeMo agent already running on port %s", config["port"])
            return

    try:
        psutil.Process().nice(psutil.BELOW_NORMAL_PRIORITY_CLASS)
    except Exception:
        pass

    from .collect import collector
    from .storage import scanner
    from .cloud import cloud
    from .server import app
    import uvicorn

    from .media import media
    from .sysinfo import sysinfo

    collector.extras["media"] = lambda: media.state
    collector.extras["*sysinfo"] = sysinfo.state
    collector.start()
    scanner.start()
    media.start()
    sysinfo.start()
    cloud.start()
    log.info("HeMo agent starting on http://127.0.0.1:%s (tailnet: %s)", config["port"], cloud.agent_url)
    uvicorn.run(app, host="127.0.0.1", port=config["port"], log_level="warning", access_log=False,
                log_config=None)


if __name__ == "__main__":
    main()
