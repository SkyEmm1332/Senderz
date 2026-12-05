# Senderz

Senderz est une petite application locale de transfert de fichiers entre un ordinateur et un téléphone. Le serveur tourne sur l’ordinateur, donc les fichiers reçus sont écrits directement dans `Téléchargements\PhoneDrop`, sans autorisation navigateur ni bouton « Télécharger ».

## Utilisation

```powershell
npm install
npm start
```

1. Ouvre `http://localhost:4790` sur l’ordinateur.
2. Scanne le QR code ou saisis le code à 6 chiffres sur le téléphone.
3. Envoie des fichiers depuis le téléphone : ils apparaissent automatiquement sur le PC.
4. Depuis le PC, choisis un appareil puis envoie des fichiers : le téléphone peut les télécharger.

Le terminal affiche aussi les adresses réseau à utiliser depuis le téléphone.

## Fonctionnalités

- Appairage par code, lien ou QR code.
- Transfert téléphone → PC avec sauvegarde automatique dans `PhoneDrop`.
- Transfert PC → téléphone.
- Envoi vers tous les appareils ou vers un appareil précis.
- Mise à jour en direct via Server-Sent Events.
- Aucune permission de dossier demandée au navigateur.
- Protection contre les chemins `../` et les noms de fichiers dangereux.

## Configuration

Les variables sont lues dans l’environnement du processus :

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `SENDERZ_PORT` | `4790` | Port HTTP |
| `SENDERZ_HOST` | `0.0.0.0` | Interface d’écoute |
| `SENDERZ_DATA` | `./data` | Appareils, index et fichiers temporaires |
| `SENDERZ_INBOX` | `~/Downloads/PhoneDrop` | Dossier de réception sur le PC |
| `SENDERZ_HOST_KEY` | généré dans `data/host-token` | Accès hôte distant |
| `SENDERZ_PUBLIC_URL` | — | URL publique derrière un tunnel |
| `SENDERZ_MAX_FILE_SIZE` | `20 Go` | Taille maximale d’un fichier |

`.env` n’est pas chargé automatiquement. Définis les variables dans le terminal ou dans le service qui démarre Senderz.

## Accès hors du réseau local

Le serveur doit rester joignable par le téléphone. Pour un accès distant, expose le port local avec un tunnel, par exemple :

```powershell
cloudflared tunnel --url http://localhost:4790
```

Renseigne l’URL du tunnel dans le champ « Adresse publique » de l’interface hôte, puis régénère le lien. Un site hébergé sur Render ne peut pas écrire dans le dossier `Téléchargements` d’un PC distant.

## Tests

```powershell
npm test
```

Les tests couvrent l’appairage, l’écriture téléphone → PC, le téléchargement PC → téléphone, les chemins dangereux et l’accès non autorisé.

## Structure

```text
server/
  index.js      Démarrage du serveur
  app.js        Routes HTTP et API
  config.js     Ports et dossiers
  auth.js       Authentification hôte et appareils
  devices.js    Appareils appairés
  pairing.js    Codes et liens d’appairage
  files.js      Réception, stockage et envoi de fichiers
  events.js     Mise à jour en direct
  network.js    Adresses réseau et URLs publiques
  store.js      Écriture JSON atomique
public/
  index.html    Interface fonctionnelle
  styles.css    Styles
  app.js        Logique PC et téléphone
test/
  transfer.test.js
```
