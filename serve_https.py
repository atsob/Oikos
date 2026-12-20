"""Starts the Oikos web app over HTTPS by itself, for installs without the nginx proxy of docker-compose.yml:
NAS and GUI compose tools (docker/nas/compose.yaml) and the Unraid templates (docker/unraid/).

    python serve_https.py            # in the container, instead of `uvicorn api.main:app ...`

Oikos's sign-in cookies are always Secure, so browsers keep them only over HTTPS: plain HTTP from another machine
cannot sign in. This serves HTTPS on port 8443 with the certificate in /app/secrets/tls/ (cert.pem and key.pem):
  - your own certificate, if you put those two files there (a reverse proxy in front can also use plain HTTPS to it);
  - otherwise a self-signed one, made on the first start and kept, for this machine's name, localhost and the names
    or addresses in OIKOS_HOSTS (comma-separated, e.g. "nas.local,192.168.1.20"). Browsers warn about it once.
Environment: OIKOS_HTTPS_PORT (default 8443), OIKOS_WORKERS (default 3), OIKOS_HOSTS.
"""
import datetime
import ipaddress
import os
import socket
import sys

TLS_DIR = os.path.join(os.getenv("OIKOS_SECRETS_DIR", "/app/secrets"), "tls")
CERT = os.path.join(TLS_DIR, "cert.pem")
KEY = os.path.join(TLS_DIR, "key.pem")


def _names() -> list[str]:
    names = [h.strip() for h in os.getenv("OIKOS_HOSTS", "").split(",") if h.strip()]   # first: the certificate's name
    names += [socket.gethostname(), "localhost", "127.0.0.1"]
    return list(dict.fromkeys(names))


def make_self_signed() -> None:
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    names = _names()
    sans = []
    for n in names:
        try:
            sans.append(x509.IPAddress(ipaddress.ip_address(n)))
        except ValueError:
            sans.append(x509.DNSName(n))
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"Oikos ({names[0]})")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder()
            .subject_name(subject).issuer_name(subject)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(minutes=5))
            .not_valid_after(now + datetime.timedelta(days=825))
            .add_extension(x509.SubjectAlternativeName(sans), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
    os.makedirs(TLS_DIR, mode=0o700, exist_ok=True)
    old = os.umask(0o077)
    try:
        with open(KEY, "wb") as f:
            f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                      serialization.NoEncryption()))
        with open(CERT, "wb") as f:
            f.write(cert.public_bytes(serialization.Encoding.PEM))
    finally:
        os.umask(old)
    print(f"Oikos: made a self-signed HTTPS certificate for {', '.join(names)} in {TLS_DIR}", flush=True)


def main() -> None:
    if not (os.path.isfile(CERT) and os.path.isfile(KEY)):
        make_self_signed()
    port = os.getenv("OIKOS_HTTPS_PORT", "8443")
    workers = os.getenv("OIKOS_WORKERS", "3")
    args = ["uvicorn", "api.main:app", "--host", "0.0.0.0", "--port", port, "--workers", workers,
            "--ssl-certfile", CERT, "--ssl-keyfile", KEY]
    sys.stdout.flush()
    os.execvp(args[0], args)


if __name__ == "__main__":
    main()
