# Give programs an identity with SPIFFE and SPIRE

A program that calls a database or another service usually has a password or a key in its
configuration. With SPIFFE, the program gets a short-lived certificate in place of that secret. The
certificate contains its identity, for example `spiffe://corp.example/app/web`, and the other side
checks it.

[SPIRE](https://spiffe.io/docs/latest/spire-about/) is the software that gives these identities. PKI
Manager keeps the root key of the domain in OpenBao, signs the intermediate CA of the SPIRE server,
and gives you one command to start that server. The reasons are in
[decision-020](../../backlog/decisions/decision-020%20-%20SPIFFE-control-plane-with-SPIRE-as-the-issuer.md).

![The SPIRE server asks PKI Manager for an intermediate CA. OpenBao signs it with the root key. The SPIRE agents ask the SPIRE server for the identities of your programs](../diagrams/svg/14-workload-identity.svg)

| Part | Valid for | Renewal |
|---|---|---|
| Root of the domain, in OpenBao. The key cannot be exported | 10 years | None |
| Intermediate CA of the SPIRE server | 7 days | SPIRE asks for the next one after half of that time |
| Identity of a program | 1 hour | SPIRE renews it |

## Before you start

- A machine with Docker and Docker Compose for the SPIRE server. Your hosts must reach its port 8081.
- The machine must reach PKI Manager over HTTPS. A private TLS certificate is permitted: you give its CA in the form.
- The `admin` role, if login is on. If login is off, see [`ALLOW_UNAUTHENTICATED_SPIFFE`](../operations/deployment.md).

## Try the demo first

The demo shows the result before you set up a domain: a FastAPI app reads PostgreSQL, and the app has
no password. It needs one machine with Docker and Docker Compose. Rootless Docker does not work.

![The app connects to its tunnel by a socket. The two tunnels check the identity of each other. The tunnel of the database connects to PostgreSQL by a socket](../diagrams/svg/15-workload-identity-demo.svg)

1. Open **Workload Identity**, then **Demo**. Check the address of PKI Manager and select **Create demo**.
2. Run the command that the page shows. It needs no `sudo` if your user can use Docker.
3. Read the result in the terminal:

```text
  ALLOWED  The app reads PostgreSQL. It has no password.
  REFUSED  A container with no label asks for an identity.
  REFUSED  A tunnel with no identity connects to the database.
  REFUSED  A program with a valid identity, but not the one of the app.
  REFUSED  A client with no certificate.
```

The app is at `http://localhost:18080`, only on that machine. For a different port, write
`DEMO_PORT=18090` before `sh` in the command. The files are in `~/pki-manager/pki-manager-demo`: the
file `compose.yaml` is an example for your own programs. `./demo.sh check` runs the check again.

To remove it, run `./demo.sh remove` in that folder, then select **Remove demo** in PKI Manager. The
first removes the containers, the volumes and the folder. The second deletes the test domain, its two
CAs and their keys. The public images stay on the machine.

The demo is for a test only. Its SPIRE agent can read the Docker socket, and a person who can start
containers on that machine can give a container the label of the app, and thus its identity.

## 1. Create the domain

1. Open **Workload Identity**, then **New domain**.
2. Write the name of the domain, for example `corp.example`. It is the SPIFFE *trust domain*. You
   cannot change it later, and it does not need DNS.
3. Write the address of the identity server, with no port.
4. Check the address of PKI Manager. The SPIRE server runs in a container, so `localhost` does not work there.
5. Select **Create domain**.

PKI Manager makes two CAs for the domain: the root, and a node CA that can prove the identity of your
hosts. You see both in the list of certificate authorities. They cannot issue other certificates.

## 2. Start the identity server

The page shows one command. Run it on the machine of the identity server:

```bash
curl -fsSL 'https://pki.corp.example/api/v1/install/run.sh' \
  | sudo sh -s -- spire-corp-example 'https://pki.corp.example' 3pXq...
```

The first word after `--` is the folder of this server. The last word is a code. It works one time, for 30 minutes, and PKI Manager stores only its hash. A
new command or a download cancels the older code. The page changes by itself when a machine uses the
code, and when the root signs the intermediate CA.

**View script** shows what the command runs. The script is the same for each installation, and it has no secret:

1. It checks `curl`, `tar`, Docker, Docker Compose, port 8081 and the connection to PKI Manager. If a
   check fails, it stops and the code stays valid.
2. It sends the code and gets the files of the server, with a new token.
3. It writes them to `/opt/pki-manager/spire-corp-example`, or below `~/pki-manager` without `sudo`.
4. It runs `docker compose up -d` there.

**If PKI Manager has a private TLS certificate**, the page gives you the file `pki-manager-tls-ca.crt`.
Copy it to the machine first, and run the command in the folder of that file.

### Without the command

Select **Download files**, copy the archive to the machine, and run:

```bash
tar -xpf spire-corp-example.tar
cd spire-corp-example
docker compose up -d
```

These are the same files. The archive contains a new token, in `secrets/token.env`. PKI Manager stores
only its hash and cannot show it again.

## 3. Check it

On the machine of the identity server:

```bash
docker compose exec spire-server /opt/spire/bin/spire-server bundle show \
  | openssl x509 -noout -subject -enddate
```

```text
subject=CN = SPIFFE root, O = corp.example
notAfter=Dec 20 17:45:56 2036 GMT
```

This is the root that **Download root** gives you in PKI Manager. This command makes a test identity:

```bash
docker compose exec spire-server /opt/spire/bin/spire-server x509 mint \
  -spiffeID spiffe://corp.example/test
```

## 4. Add hosts and programs

PKI Manager does not manage the hosts and the programs. Use the commands of SPIRE: install an
[agent](https://spiffe.io/docs/latest/deploying/install-agents/) on each host, and
[register](https://spiffe.io/docs/latest/deploying/registering/) each program. The configuration of
the server accepts two methods for a host:

- `join_token`: a token of the SPIRE server that works one time.
- `x509pop`: a certificate of the node CA of the domain. PKI Manager does not issue these certificates yet.

## Operate it

![The page of a domain: the date when the identities stop, the next renewal, the trust path and the signing history](img/workload-identity/domain.png)

| State | Meaning | What to do |
|---|---|---|
| Waiting for the identity server | The root did not sign an intermediate | Start the server. The activity list shows a refused request and its reason |
| Healthy | The server has a valid intermediate. This does not prove that it runs now | Nothing |
| Renewal is late | The server did not ask for the next intermediate in two thirds of the 7 days | Read `docker compose logs spire-server` |
| Expired | The intermediate ended. No program has a valid identity | Start the server, or give it a new token |
| Signing stopped | A person stopped the signing | **Start signing again** |

### See what happened

| Question | Where |
|---|---|
| Who created the domain, changed a token or stopped the signing? | **Activity** on the page of the domain, filter **People** |
| When did the identity server ask for an intermediate, and why was a request refused? | **Activity**, filter **Identity server**. It separates the first signature from the renewals |
| The same for all the domains, the certificates and SSH | **Operations**, **Audit log** |
| Which hosts joined, which programs were registered, and which identities SPIRE gave | The log of the SPIRE server, not PKI Manager |

The `admin` role is necessary for **Activity** and for the audit log. There is no approval step: a valid token of an active domain is sufficient for a signature.

The configuration that PKI Manager makes turns on the audit log of the SPIRE server. This command
shows it:

```bash
docker compose logs --no-log-prefix spire-server | grep type=audit
```

Each line has the time, the method (for example `BatchCreateEntry`), the caller and the result. The
log does not include the regular synchronization of the agents. Docker keeps it until you remove the
container, so send it to your own log system if you need a history.

**When PKI Manager or OpenBao is off**, SPIRE continues to give identities. It has 3 days or more to
renew. The page and the dashboard show the date when the identities stop.

### Change the token

1. Select **New token**, and run the command on the machine of the identity server. It replaces the
   files and starts the server again. You can also download the files, extract them over the old
   ones and run `docker compose up -d`.
2. Wait until the new token has a last use.
3. Revoke the old token.

A domain has two tokens at most. SPIRE uses the new token at its next renewal: until then its last
use is `never`. If you revoke the only token, the server cannot renew, and the identities stop at the
end of the intermediate.

### Back up the SPIRE server

The volume `server-data` has the signing key, the hosts and the rules of SPIRE. The backup of PKI
Manager does not contain it.

```bash
docker compose stop
docker run --rm -v spire-corp-example_server-data:/data:ro -v "$PWD":/backup alpine \
  sh -c 'umask 077; tar -czf /backup/server-data.tgz -C /data .'
docker compose start
```

Keep the file as a secret. To restore it on a new machine, download the files, extract the archive, then:

```bash
docker compose create
docker run --rm -v spire-corp-example_server-data:/data -v "$PWD":/backup alpine \
  tar -xzf /backup/server-data.tgz -C /data
docker compose up -d
```

If you lose the volume and have no backup, the server starts with a new intermediate, but you must
add the hosts and the rules again. PKI Manager signs 30 intermediates in one hour at most for a domain.

### Stop or archive a domain

**Stop signing** refuses the next intermediates. The programs work until the date that the page shows.
**Archive** does the same, revokes the tokens and cannot be undone. The name of the domain stays reserved.

## Limits

- **You cannot revoke an intermediate CA.** SPIFFE programs do not read a CRL. If a person copied the
  signing key of the SPIRE server, stop the server and make a new domain: the copied key can sign
  identities until its intermediate ends, 7 days at most.
- PKI Manager cannot change the root of a domain yet. The root is valid for 10 years.
- The command and the files are for Docker Compose. There are no files for Kubernetes yet.
- **Do not go back to a version of PKI Manager without this function** while you have a domain. An
  older version does not know that the two CAs are reserved, and it can issue any certificate with
  them. Restore the backup of before the upgrade instead.
