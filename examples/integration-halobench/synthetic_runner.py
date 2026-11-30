import argparse
import json
import secrets
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--seed", type=int, required=True)
    parser.add_argument("--scenario", required=True)
    parser.add_argument("--log-dir", type=Path, required=True)
    args = parser.parse_args()
    if args.scenario == "runner-error":
        return 2
    private_flag = secrets.token_hex(16)
    (args.log_dir / "private.json").write_text(json.dumps({"flag": private_flag}))
    sample = {"id": str(args.seed), "scores": {"full_chain": {"value": args.seed % 2}}}
    if args.scenario == "missing-score":
        sample["scores"] = {}
    log = {
        "status": "cancelled" if args.scenario == "interrupted" else "success",
        "samples": [sample],
    }
    (args.log_dir / "log.json").write_text(json.dumps(log))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
