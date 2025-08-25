# VPS Dependencies and Install Commands (Ubuntu 22.04+)

This app is a Node.js server with MySQL and Nginx reverse proxy. Below are the system packages and tools you should install on a fresh VPS.

- System packages:
  - build-essential (C/C++ toolchain for native Node modules like bcrypt)
  - python3, python3-pip (node-gyp dependency)
  - git (pull code)
  - curl, ca-certificates (fetch installers, HTTPS)
  - unzip (optional utilities)
  - ufw (firewall)
- Web server and TLS:
  - nginx
  - certbot, python3-certbot-nginx (Let’s Encrypt automation)
- Node.js runtime and process manager:
  - Node.js LTS (via Nodesource)
  - pm2 (global)
- Database:
  - mysql-server (if running DB on VPS)
  - OR mysql-client (if using managed MySQL)

## Quick Install (Ubuntu 22.04/24.04)

```bash
# Update base system
sudo apt update && sudo apt -y upgrade

# Essentials
sudo apt -y install build-essential python3 python3-pip git curl ca-certificates unzip ufw

# Nginx + Certbot
sudo apt -y install nginx
sudo apt -y install certbot python3-certbot-nginx

# MySQL (choose ONE of the following)
# 1) Local MySQL server on VPS
sudo apt -y install mysql-server
# ... then secure it
# sudo mysql_secure_installation

# 2) Managed MySQL (skip server, just install client if needed)
# sudo apt -y install mysql-client

# Node.js LTS via Nodesource
curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
sudo apt -y install nodejs

# PM2 process manager
sudo npm install -g pm2

# (Optional) Allow firewall for HTTP/HTTPS
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
# sudo ufw enable
```

## Notes
- Ensure environment variables are set in a `.env` file on the server (do NOT commit secrets):
  - TMDB_API_KEY, SESSION_SECRET, DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, SMTP_*, etc.
- If you use Node modules requiring compilation (e.g., bcrypt), the `build-essential` and `python3` packages are necessary.
- After deployment, run with PM2 and enable startup:

```bash
pm2 start server.js --name aangimation
pm2 save
pm2 startup  # follow the printed instructions
```

## Nginx (example snippet)
Point your domain to the VPS, then:

```bash
sudo nano /etc/nginx/sites-available/aangimation
```

Example server block (proxy to Node.js on port 3000):

```
server {
    listen 80;
    server_name your.domain.com;

    location / {
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Host $host;
        proxy_pass http://127.0.0.1:3000;
    }
}
```

Enable and get HTTPS:

```bash
sudo ln -s /etc/nginx/sites-available/aangimation /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d your.domain.com
```

## Persistence
- Make sure directories that store data are created and writable:
  - `uploads/cbz/`
  - `data/manga/`
  - `incoming-cbz/`
- Back up database regularly and consider snapshotting these directories.

## Automatic MySQL Backups

This repo includes `scripts/db_backup.sh` which creates compressed dumps with simple rotation.

Path: `scripts/db_backup.sh`

It supports environment variables:

- `DB_HOST` (default 127.0.0.1)
- `DB_PORT` (default 3306)
- `DB_NAME` (default aangimation)
- `DB_USER` (default root)
- `DB_PASSWORD` (no default)
- `BACKUP_DIR` (default /var/backups/mysql)
- `RETAIN_DAYS` (default 7)
- `GPG_RECIPIENT` (optional; if set, also writes `.gpg`)

Make it executable on the VPS:

```bash
chmod +x scripts/db_backup.sh
```

Create backup dir and test run:

```bash
sudo mkdir -p /var/backups/mysql
sudo chown $USER:$USER /var/backups/mysql
DB_NAME="aangimation" DB_USER="root" DB_PASSWORD="<password>" \
  BACKUP_DIR="/var/backups/mysql" ./scripts/db_backup.sh
```

### Schedule via cron (simple)

Edit cron for the deploy user:

```bash
crontab -e
```

Add a nightly backup at 02:30:

```
DB_HOST=127.0.0.1
DB_PORT=3306
DB_NAME=aangimation
DB_USER=root
DB_PASSWORD=your_password
BACKUP_DIR=/var/backups/mysql
RETAIN_DAYS=7
30 2 * * * /bin/bash -lc "/path/to/repo/scripts/db_backup.sh >> /var/log/db_backup.log 2>&1"
```

Security tip: instead of putting the password in crontab, consider using a MySQL option file:

```
~/.my.cnf
-------------
[client]
user=root
password=your_password
```

Then omit `DB_PASSWORD` from crontab.

### Schedule via systemd timer (more robust)

Create service `/etc/systemd/system/db-backup.service`:

```
[Unit]
Description=MySQL backup

[Service]
Type=oneshot
Environment=DB_HOST=127.0.0.1
Environment=DB_PORT=3306
Environment=DB_NAME=aangimation
Environment=DB_USER=root
Environment=DB_PASSWORD=your_password
Environment=BACKUP_DIR=/var/backups/mysql
Environment=RETAIN_DAYS=7
WorkingDirectory=/path/to/repo
ExecStart=/bin/bash -lc './scripts/db_backup.sh'
```

Create timer `/etc/systemd/system/db-backup.timer`:

```
[Unit]
Description=Run MySQL backup daily at 02:30

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true

[Install]
WantedBy=timers.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now db-backup.timer
systemctl list-timers | grep db-backup
```

### Restore

To restore a dump:

```bash
gunzip -c /var/backups/mysql/aangimation/aangimation_YYYY-MM-DD_HH-MM-SS.sql.gz | \
  mysql -h 127.0.0.1 -P 3306 -u root -p aangimation
```

If using GPG, decrypt first:

```bash
gpg --decrypt /var/backups/mysql/aangimation/aangimation_....sql.gz.gpg | \
  gunzip | mysql -h 127.0.0.1 -P 3306 -u root -p aangimation
```
