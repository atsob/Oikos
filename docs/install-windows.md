# Oikos on Windows

Oikos runs on a Windows PC with [Docker Desktop](https://www.docker.com/products/docker-desktop/). It is **one container** with its own
database inside (`atsob/oikos:all-in-one`), so there is nothing else to set up.

> **New, and not yet widely tested.** If something doesn't work on your PC, please open an
> [issue](https://github.com/atsob/Oikos/issues) with the message you see.

**Is a PC the right place?** Prices, alerts, bank sync and backups run only while the PC is on and awake. That is fine for trying Oikos
or for using it now and then. To have it work all day, a [NAS](install-nas.md) or a small [Linux server](../INSTALL.md) is better, and
you can move there later with a backup.

**Several people on this PC?** One install is enough for everyone: see [Several people on one PC](#several-people-on-one-pc). To have Oikos
start with Windows, before anyone signs in, see [Start with Windows](#start-with-windows-for-everyone-on-the-pc).

## Install

1. **Install Docker Desktop** on 64-bit Windows 10 or 11 and start it. If it asks for WSL 2, accept, and restart the PC when told to.
   It is free for personal use. In its **Settings → General**, turn on starting it when you sign in to Windows.
2. **Open PowerShell** from the Start menu (not as administrator) and paste this line:

   ```powershell
   irm https://raw.githubusercontent.com/atsob/Oikos/main/install-windows.ps1 -OutFile "$env:TEMP\install-oikos.ps1"; powershell -ExecutionPolicy Bypass -File "$env:TEMP\install-oikos.ps1"
   ```

   It asks for your time zone, whether other devices at home may open Oikos, whether to update it automatically, and your first admin username and password. Then it
   downloads Oikos, starts it and opens it in your browser. Read the
   [script](../install-windows.ps1) first if you like. `-ExecutionPolicy Bypass` counts for this one run only and changes no setting
   of Windows.
3. **Sign in** at `https://localhost:8443`. The browser warns once about the certificate, because it was made on your PC: choose to
   continue. Admins set up two-factor sign-in at the first sign-in, so have an authenticator app ready.

In Edge or Chrome, **Install app** in the browser's menu gives Oikos its own window and an icon in the Start menu.

## Update

**Automatically:** answer yes when the script asks, or set `OIKOS_AUTO_UPDATE=yes` in `oikos.env` (see below). Windows then looks for a new
release once a day at 05:00, or later when the PC is on again. For a new one, it:

1. makes a backup of the database;
2. starts the new release, which takes a minute or two;
3. goes back to the release before if the new one does not start, and waits for the next release.

It needs no administrator rights and works while you are signed in to Windows and Docker Desktop is running. `update.log` in the `Oikos` folder says
what it did. You find it in Task Scheduler as *Oikos update (oikos)*. `OIKOS_AUTO_UPDATE=no` removes it.

**By hand:** paste the install line again. It makes the same backup, fetches the newest Oikos and restarts it. Your data and settings stay.

## Several people on one PC

One person installs Oikos. The others don't need Docker Desktop or the install line:

1. In Oikos, the person who installed it adds a user for each of the others: Admin, Limited (only certain accounts) or Read-only.
2. The others sign in to Windows as themselves, open `https://localhost:8443` and use their own Oikos login. The browser warns about the
   certificate once for each Windows user.

Good to know:

- **The person who installed it has to stay signed in to Windows**, because Docker Desktop runs in their account. *Lock* and *Switch user*
  should keep it running (not yet tested); *Sign out* stops Oikos for everyone. After a restart, that person signs in first.
- **Nobody else should run the install line.** Docker Desktop normally keeps the containers of each Windows user apart, so a second person
  would get a second, empty Oikos, or the message that the port is already in use.
- **The settings and backups** are in the folder of the person who installed it.

If nobody can stay signed in, use the next section, or a [NAS](install-nas.md) or a small [Linux server](../INSTALL.md).

## Start with Windows, for everyone on the PC

Docker Desktop starts only after someone signs in. To have Oikos start with the PC and run whoever is signed in, put it in a small Linux
virtual machine with Hyper-V, which is part of Windows **Pro, Enterprise and Education** (not Home). Docker Desktop is not needed for this.

> **Not yet tested from start to end.** It uses the normal [Linux installer](../README.md#linux). If a step doesn't work, please open an
> [issue](https://github.com/atsob/Oikos/issues).

It keeps about 4 GB of memory in use, so the PC should have 16 GB, and about 40 GB of disk space.

1. **Turn on Hyper-V.** In PowerShell **as administrator**, then restart the PC when it asks:

   ```powershell
   Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All
   ```
2. **Download** [Ubuntu Server](https://ubuntu.com/download/server), the LTS version (an `.iso` file).
3. **Give it a way to your network.** In *Hyper-V Manager → Virtual Switch Manager*, make an **External** switch on the PC's network card.
   The network may drop for a moment. A cable is more reliable than Wi-Fi here.
4. **Make the virtual machine.** *New → Virtual Machine*: name `Oikos`, **Generation 2**, 4096 MB of memory, the external switch, a disk of
   40 GB and the Ubuntu file. Before the first start, open its *Settings → Security* and choose the Secure Boot template
   **Microsoft UEFI Certificate Authority**; otherwise Ubuntu does not start.
5. **Install Ubuntu** in its window. The suggested answers are fine; don't choose Docker from its list of extra programs.
6. **Install Docker** in Ubuntu as [Docker describes](https://docs.docker.com/engine/install/ubuntu/#install-using-the-repository), then
   **Oikos**:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/atsob/Oikos/main/install.sh -o install.sh && sudo bash install.sh
   ```

   At the end it prints the address to open, such as `https://192.168.1.50:8443`. It works for every user of the PC and for other devices at
   home. In your router, reserve that address for the virtual machine, so it stays the same.
7. **Let it start with Windows.** In PowerShell **as administrator**:

   ```powershell
   Set-VM -Name Oikos -AutomaticStartAction Start -AutomaticStopAction ShutDown -AutomaticCheckpointsEnabled $false
   ```

   It then starts with the PC and shuts down properly with it. Restart the PC once, wait a few minutes, and open the address from a phone
   before anyone signs in to Windows.

- **Sleep:** Oikos stops while the PC sleeps. In *Settings → System → Power*, set sleep to *Never* if it should work all day.
- **Updates:** run `sudo bash install.sh --upgrade` in the virtual machine for Oikos, and `sudo apt update && sudo apt upgrade` for Ubuntu.
- **Backups** are inside the virtual machine, in `/opt/oikos/database_backups`, and the two-factor key in `/opt/oikos/secrets`. Copy both to
  another disk or a cloud drive.
- **Checkpoints** of Hyper-V are no replacement for backups: going back to one also takes your data back to that moment.

## Where things are

| What | Where |
|---|---|
| Settings | `oikos.env` in the `Oikos` folder of your user folder |
| Oikos's own backups | `Oikos\backups` |
| A copy of the two-factor key | `Oikos\secrets`, made each time you run the script again |
| The database | the Docker volume `oikos-data` |

- **Copy `backups` and `secrets` to another disk or a cloud drive.** After setting up two-factor sign-in, run the script once more to get
  the copy of the key. Without the key, two-factor sign-in has to be reset for every user.
- **The database is not in a normal folder.** Deleting the volume `oikos-data`, *Reset to factory defaults* or *Clean / Purge data* in
  Docker Desktop, or uninstalling Docker Desktop, deletes it. Then only the backups are left.

## Change settings

Open `oikos.env` with Notepad, change it, save, and paste the install line again.

- **Another port:** `OIKOS_PORT`, if another program uses 8443.
- **Open Oikos from a phone or another computer:** `OIKOS_BIND=0.0.0.0`. Then use `https://<this PC's address>:8443`, and allow Docker if
  Windows Firewall asks. Do this only in a network you trust, and don't forward the port on your router.
- **Local AI assistant:** install [Ollama](https://ollama.com) on the PC, and remove the `#` before `AI_PROVIDER=ollama` and `OLLAMA_IP`.
- **Market data keys, Telegram, Claude:** remove the `#` and add your key.
- **Automatic updates:** `OIKOS_AUTO_UPDATE`, `yes` or `no`.

## If something goes wrong

- **"Port 8443 is already in use":** another Windows user of this PC may already run Oikos. Then open `https://localhost:8443` instead of
  installing it again. If it is another program, choose another port (see above).
- **"Docker is installed but not running":** start Docker Desktop and wait until it says it is running.
- **Docker Desktop doesn't start and mentions virtualization:** it has to be turned on in the PC's BIOS or UEFI settings.
- **Oikos doesn't open after a restart of the PC:** Docker Desktop has to be running; Oikos then starts by itself.
- **No admin can sign in** (phone and recovery codes lost): `docker exec oikos python -m api.mfa_reset <username>` turns two-factor sign-in off
  for that user; the next sign-in sets it up again.
- **See what Oikos says:** `docker logs --tail 50 oikos`

## Remove

This stops and removes Oikos and its automatic updates, but keeps the data:

```powershell
Unregister-ScheduledTask -TaskName 'Oikos update (oikos)' -Confirm:$false -ErrorAction SilentlyContinue; docker stop -t 60 oikos; docker rm oikos
```

To delete the data as well, which cannot be undone, first copy your backups somewhere safe, then run `docker volume rm oikos-data` and
delete the `Oikos` folder.
