# Oikos on a NAS: OpenMediaVault, Unraid, Portainer and other compose tools

On a Windows PC, see [install-windows.md](install-windows.md) instead.

The main install (`install.sh`, [INSTALL.md](../INSTALL.md)) runs Oikos on the host network with an nginx proxy for HTTPS.
On a NAS it is usually easier to use one of these instead. They need no files beside them, no host networking and no
command line beyond pasting:

| Your system | Use |
|---|---|
| OpenMediaVault (compose plugin), Portainer, Dockge, Synology / QNAP Container Manager | [`docker/nas/compose.yaml`](../docker/nas/compose.yaml) |
| Unraid | **Oikos** in the **Apps** tab (Community Applications) |

The compose file runs three containers (on Unraid they are one):

- **Oikos-DB**: Oikos's own PostgreSQL 16 with pgvector;
- **Oikos**: the web app;
- **Oikos-Scheduler**: prices, FX rates, recurring entries, alerts and backups on a timetable.

Oikos serves **HTTPS itself** on port 8443, because its sign-in only works over HTTPS. On the first start it makes a
self-signed certificate, so your browser warns once: accept it, or put your own `cert.pem` and `key.pem` in the
secrets folder under `tls/` and restart Oikos. Behind a reverse proxy (Nginx Proxy Manager, SWAG, Caddy, Traefik),
point the proxy at `https://<nas>:8443`.

After the first start, open `https://<nas>:8443` and sign in with the first admin you set. Admins set up two-factor
sign-in at their first sign-in. Then remove the admin password from the settings: it is only used to create the account.

**Keep a copy of the secrets folder** (`secrets/`, with `mfa.key`) somewhere safe. Without it, two-factor sign-in has to
be reset for every user. Oikos's database backups go to the backups folder; copy that off the NAS too.

---

## OpenMediaVault (openmediavault-compose plugin)

1. **Services → Compose → Settings**: choose a **Data** shared folder if you haven't. Oikos's data goes in a folder
   `oikos` inside it.
2. **Services → Compose → Files → Add**. Name: `oikos`. Paste [`docker/nas/compose.yaml`](../docker/nas/compose.yaml)
   into **File**. Leave `CHANGE_TO_COMPOSE_DATA_PATH` as it is: the plugin replaces it with the Data folder's path.
3. In **Environment** (the stack's `.env`), set:
   ```
   OIKOS_DB_PASSWORD=<a long random password>
   OIKOS_ADMIN_PASSWORD=<the first admin's password>
   OIKOS_TIMEZONE=Europe/Berlin
   OIKOS_HOSTS=<the NAS's name and IP, e.g. nas.local,192.168.1.20>
   ```
   Optional: `OIKOS_PORT` (default 8443), and the extras from [`.env.example`](../.env.example) such as
   `EODHD_API_KEY` or `TELEGRAM_BOT_TOKEN`.
4. **Save**, then select the file and press **Pull**, then **Up**. Pull first: Up does not fetch a newer image when the
   NAS already has an older `atsob/oikos:latest`. The first start takes a minute while the database is created.
5. Open `https://<nas>:8443`. After signing in, remove `OIKOS_ADMIN_PASSWORD` from Environment and press **Up** again.

**Updating:** select the file and press **Pull**, then **Up**. Settings and data stay.

## Portainer, Dockge, Synology / QNAP

Create a stack from [`docker/nas/compose.yaml`](../docker/nas/compose.yaml) and set the same variables as above, plus
`OIKOS_DATA` to an absolute folder on the NAS, e.g. `/volume1/docker/oikos`. Without it the stack would write to a folder
literally named `CHANGE_TO_COMPOSE_DATA_PATH`. Updating: pull the images and redeploy the stack.

## Unraid

On Unraid, Oikos is **one container** with its own database inside (`atsob/oikos:all-in-one`), and it is in Community Applications.

1. Open **Apps**, search for **Oikos** and press **Install**.
2. Set **First admin password** and press **Apply**.
3. Open Oikos from its WebUI link (`https://<server>:8443`). The browser warns once about the certificate. The first sign-in sets up
   two-factor sign-in, so have an authenticator app ready. Afterwards you can empty **First admin password** in the container's settings.

Without the Apps tab, add the [template](../docker/unraid/oikos-all-in-one.xml) from the Unraid terminal, then choose it under
**Docker → Add Container → Template**:

```bash
wget -O /boot/config/plugins/dockerMan/templates-user/my-Oikos.xml https://raw.githubusercontent.com/atsob/Oikos/main/docker/unraid/oikos-all-in-one.xml
```

- **Your data** is in `/mnt/user/appdata/oikos/`: `postgres/` (the database), `backups/`, `logs/` and `secrets/`. Keep the appdata
  share on an SSD pool if you have one. Copy `backups/` and `secrets/` to another place as well.
- **Don't copy `postgres/` while Oikos runs**: such a copy may not work. An appdata backup plugin that stops the container first is
  fine, and Oikos's own backups are always safe to copy.
- **Time zone:** Oikos uses the server's.
- **Updating:** Docker → **Check for Updates**. Settings and data stay. Installed before v2027-01-02.4? Update: older versions did not ask
  admins for two-factor sign-in.

---

### Moving from the NAS stack to the main install, or back

The data is the same Oikos database: make a backup under **Tools → Database**, install the other way, and restore it
there. Copy the secrets folder across too, or two-factor sign-in has to be set up again.
