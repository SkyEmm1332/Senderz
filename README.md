# Senderz

Senderz transfère des fichiers entre un ordinateur et un téléphone. Il peut tourner localement sur le PC ou sur Render pour permettre au téléphone d’y accéder hors du réseau local. Dans le mode Render, le PC autorise une fois un dossier `PhoneDrop` : les fichiers relayés par le serveur sont ensuite écrits automatiquement dans ce dossier.

## Utilisation locale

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
- Mode Render : le PC autorise `PhoneDrop` via Chrome ou Edge, puis les fichiers sont enregistrés automatiquement.
- Protection contre les chemins `../` et les noms de fichiers dangereux.

## Configuration

Les variables sont lues dans l’environnement du processus :

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `SENDERZ_PORT` | `4790` ou `PORT` | Port HTTP |
| `SENDERZ_HOST` | `0.0.0.0` | Interface d’écoute |
| `SENDERZ_DATA` | `./data` | Appareils, index et fichiers temporaires |
| `SENDERZ_INBOX` | `~/Downloads/PhoneDrop` | Dossier de réception côté serveur |
| `SENDERZ_HOST_KEY` | généré dans `data/host-token` | Accès hôte distant |
| `SENDERZ_PUBLIC_URL` | — | URL publique derrière un tunnel |
| `SENDERZ_MAX_FILE_SIZE` | `20 Go` | Taille maximale d’un fichier |

`.env` n’est pas chargé automatiquement. Définis les variables dans le terminal ou dans le service qui démarre Senderz.

## Déploiement Render

Le dépôt contient `Dockerfile` et `render.yaml`.

1. Dans Render, ajoute la variable `SENDERZ_HOST_KEY` avec une valeur longue et aléatoire.
2. Laisse Render fournir `PORT` et garde `SENDERZ_INBOX=/tmp/PhoneDrop`.
3. Sur le PC, ouvre l’URL Render avec `?host=TA_CLE` une première fois :
   `https://ton-service.onrender.com/?host=TA_CLE`
   La clé est mémorisée et retirée de l’URL. Une connexion manuelle est aussi disponible sous « Je suis sur l’ordinateur ».
4. Clique sur **Autoriser PhoneDrop**, choisis `Téléchargements` (ou un autre emplacement), et accepte l’écriture. Senderz crée le sous-dossier `PhoneDrop`.
5. Laisse la page PC ouverte : chaque fichier reçu est téléchargé depuis Render puis écrit dans le dossier autorisé.

Le disque Render est éphémère : les appareils appairés et les fichiers en attente sont perdus au redémarrage du service. Les copies déjà écrites sur le PC restent intactes. Le sélecteur de dossier fonctionne sur Chrome et Edge de bureau ; la page doit être servie en HTTPS, ce qui est le cas sur Render.

## Accès local hors du réseau

Pour éviter Render, expose le serveur local avec un tunnel :

```powershell
cloudflared tunnel --url http://localhost:4790
```

Renseigne l’URL du tunnel dans le champ « Adresse publique » de l’interface hôte, puis régénère le lien.

## Tests

```powershell
npm test
```

Les tests couvrent l’appairage, l’écriture téléphone → PC, le téléchargement PC → téléphone, les chemins dangereux et l’accès non autorisé.

## Structure

```text
Dockerfile      Image Render
render.yaml     Configuration du service Render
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
