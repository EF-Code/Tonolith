#!/usr/bin/env python3
"""Start an isolated TON validator using the binaries from a TON release archive."""

import argparse
import base64
import json
import os
import shutil
import subprocess
from pathlib import Path


def binary(ton_dir, name):
    app_run = ton_dir / "unpacked" / name / "squashfs-root" / "AppRun"
    return app_run if app_run.is_file() else ton_dir / name


def tl(kind, **fields):
    return {"@type": kind, **fields}


def b64(value):
    return base64.b64encode(value).decode("ascii")


def make_key(generator, genesis, keyring, name):
    result = subprocess.run(
        [generator, "-m", "keys", "-n", name], cwd=genesis, check=True,
        text=True, capture_output=True,
    )
    key_hash, encoded_hash = result.stdout.split()
    shutil.move(genesis / name, keyring / key_hash.upper())
    return encoded_hash, (genesis / f"{name}.pub").read_bytes()[4:]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ton-dir", type=Path, required=True)
    parser.add_argument("--work-dir", type=Path, default=Path("build/local-validator"))
    parser.add_argument("--adnl-port", type=int, default=32120)
    parser.add_argument("--lite-port", type=int, default=32121)
    args = parser.parse_args()
    ton_dir, directory = args.ton_dir.resolve(), args.work_dir.resolve()
    config_path = Path(__file__).resolve().parents[1] / "spec/v2/local-validator-config.json"
    parameters = json.loads(config_path.read_text())
    # Decode and re-encode the cells before inserting them into the Fift source.
    parameter_lines = [
        f"B64{{{b64(base64.b64decode(parameters[str(index)], validate=True))}}} B>boc {index} config!"
        for index in (8, 18, 20, 21, 24, 25)
    ]
    source = (ton_dir / "smartcont/gen-zerostate.fif").read_text()
    replacements = {
        "13 setglobalid": "-217 setglobalid",
        "false =: keys-from-file": "true =: keys-from-file",
        '"auto/config-code.fif" include': "\n".join(parameter_lines) + '\n"auto/config-code.fif" include',
    }
    for marker, replacement in replacements.items():
        if source.count(marker) != 1:
            raise ValueError(f"unsupported TON genesis script: expected one {marker!r}")
        source = source.replace(marker, replacement)

    os.umask(0o077)
    directory.mkdir(parents=True)
    node, genesis = directory / "node", directory / "genesis"
    genesis.mkdir()
    keyring, static = node / "keyring", node / "static"
    keyring.mkdir(parents=True)
    static.mkdir()
    generator = binary(ton_dir, "generate-random-id")
    fullnode, _ = make_key(generator, genesis, keyring, "fullnode")
    validator, validator_pk = make_key(generator, genesis, keyring, "validator")
    liteserver, liteserver_pk = make_key(generator, genesis, keyring, "liteserver")
    (genesis / "validator-keys.pub").write_bytes(validator_pk)
    (genesis / "zerostate.fif").write_text(source)
    with (genesis / "generate.log").open("w") as log:
        subprocess.run(
            [binary(ton_dir, "create-state"), "-I", f"{ton_dir / 'lib'}:{ton_dir / 'smartcont'}", "zerostate.fif"],
            cwd=genesis, check=True, stdout=log, stderr=subprocess.STDOUT,
        )
    for name in ("zerostate", "basestate0"):
        file_hash = (genesis / f"{name}.fhash").read_bytes().hex().upper()
        shutil.copyfile(genesis / f"{name}.boc", static / file_hash)

    block = dict(
        workchain=-1, shard=-(1 << 63), seqno=0,
        root_hash=b64((genesis / "zerostate.rhash").read_bytes()),
        file_hash=b64((genesis / "zerostate.fhash").read_bytes()),
    )
    loopback, expires = 2130706433, (1 << 31) - 1
    global_config = tl(
        "config.global",
        dht=tl("dht.config.global", k=3, a=3, static_nodes=tl("dht.nodes", nodes=[])),
        validator=tl("validator.config.global", zero_state=block, init_block=block, hardforks=[]),
        liteservers=[tl("liteserver.desc", ip=loopback, port=args.lite_port, id=tl("pub.ed25519", key=b64(liteserver_pk)))],
    )
    local_config = tl(
        "engine.validator.config",
        addrs=[tl("engine.addr", ip=loopback, port=args.adnl_port, categories=[0], priority_categories=[])],
        adnl=[tl("engine.adnl", id=key, category=0) for key in (fullnode, validator)],
        dht=[tl("engine.dht", id=fullnode)],
        validators=[tl(
            "engine.validator", id=validator, election_date=0, expire_at=expires,
            temp_keys=[tl("engine.validatorTempKey", key=validator, expire_at=expires)],
            adnl_addrs=[tl("engine.validatorAdnlAddress", id=validator, expire_at=expires)],
        )],
        fullnode=fullnode, liteservers=[tl("engine.liteServer", id=liteserver, port=args.lite_port)],
        gc=tl("engine.gc", ids=[]),
    )
    (node / "global.json").write_text(json.dumps(global_config))
    (node / "config.json").write_text(json.dumps(local_config))
    print(f"Starting local TON validator on 127.0.0.1:{args.lite_port}", flush=True)
    with (directory / "validator.log").open("w") as log:
        subprocess.run(
            [binary(ton_dir, "validator-engine"), "-C", node / "global.json", "-D", node,
             "--ip", f"127.0.0.1:{args.adnl_port}", "--initial-sync-delay", "0", "--skip-key-sync",
             "--threads", "2", "--celldb-cache-size", "67108864", "-v", "2"],
            check=True, stdout=log, stderr=subprocess.STDOUT,
        )


if __name__ == "__main__":
    main()
