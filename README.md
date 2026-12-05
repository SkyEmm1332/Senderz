# Senderz

Senderz transfère des fichiers entre un ordinateur et un téléphone. Il peut tourner localement sur le PC ou sur Render pour permettre au téléphone d’y accéder hors du réseau local. Dans le mode Render, le PC autorise une fois un dossier `PhoneDrop` : les fichiers relayés par le serveur sont ensuite écrits automatiquement dans ce dossier.

## Utilisation

```powershell
npm install
npm start
```

1. Ouvre `http://localhost:4790` sur l’ordinateur.
2. L’interface de cet appareil s’affiche avec son propre code à 6 chiffres, son QR code et son lien.
3. Sur le téléphone, ouvre la même adresse puis **Options → Rejoindre un autre appareil**.
4. Saisis le code affiché sur l’ordinateur, ou ouvre directement son lien ou son QR code.
5. Envoie des fichiers depuis le téléphone : ils apparaissent automatiquement sur le PC.
6. Depuis le PC, choisis un appareil puis envoie des fichiers : le téléphone peut les télécharger.

Chaque appareil possède son propre code de connexion. Le code est calculé à partir d’une empreinte stable de l’appareil (type, écran, langue, fuseau horaire et tactile), pas du navigateur : il reste donc le même si tu changes de navigateur sur le même appareil. Sur deux appareils physiquement identiques et configurés pareil, le code peut être identique.

Le menu **Options** permet de rejoindre un autre appareil ou de revenir à son propre code.

## Fonctionnalités

- Un code de connexion stable par appareil, visible dans l’interface.
- Chaque code correspond à un espace isolé : appareils et fichiers ne sont pas mélangés.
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
| `SENDERZ_DATA` | `./data` | Appareils, codes, index et fichiers temporaires |
| `SENDERZ_INBOX` | `~/Downloads/PhoneDrop` | Dossier de réception côté serveur |
| `SENDERZ_PUBLIC_URL` | — | URL publique derrière un tunnel |
| `SENDERZ_MAX_FILE_SIZE` | `20 Go` | Taille maximale d’un fichier |

`.env` n’est pas chargé automatiquement. Définis les variables dans le terminal ou dans le service qui démarre Senderz.

## Déploiement Render

Le dépôt contient `Dockerfile` et `render.yaml`.

1. Déploie le service Render. Aucune clé d’accès n’est requise.
2. Laisse Render fournir `PORT` et garde `SENDERZ_INBOX=/tmp/PhoneDrop`.
3. Ouvre l’URL Render sur le PC : son interface et son code s’affichent directement.
4. Clique sur **Autoriser PhoneDrop**, choisis `Téléchargements` (ou un autre emplacement), et accepte l’écriture. Senderz crée le sous-dossier `PhoneDrop`.
5. Sur le téléphone, ouvre la même URL puis **Options → Rejoindre un autre appareil**. Saisis le code affiché sur le PC.
6. Laisse la page PC ouverte : chaque fichier reçu est téléchargé depuis Render puis écrit dans le dossier autorisé.

Le disque Render est éphémère : les appareils appairés et les fichiers en attente sont perdus au redémarrage du service. Les codes sont dérivés de l’appareil et restent stables, mais après un redémarrage il faut ouvrir l’interface de l’appareil hôte une fois pour réenregistrer son code pour l’appairage manuel. Les copies déjà écrites sur le PC restent intactes. Le sélecteur de dossier fonctionne sur Chrome et Edge de bureau ; la page doit être servie en HTTPS, ce qui est le cas sur Render.

Comme chaque appareil peut ouvrir sa propre interface, ne partage l’URL Render qu’avec les personnes de confiance.

## Accès local hors du réseau

Pour éviter Render, expose le serveur local avec un tunnel :

```powershell
cloudflared tunnel --url http://localhost:4790
```

Renseigne l’URL du tunnel dans le champ **Adresse publique** de l’interface, puis le lien et le QR code sont mis à jour.

## Tests

```powershell
npm test
```

Les tests couvrent l’appairage, l’isolation des codes par appareil, l’écriture téléphone → PC, le téléchargement PC → téléphone, les chemins dangereux et l’accès hôte par défaut.

## Structure

```text
Dockerfile      Image Render
render.yaml     Configuration du service Render
server/
  index.js      Démarrage du serveur
  app.js        Routes HTTP et API
  config.js     Ports et dossiers
  auth.js       Résolution du rôle et de l’espace de l’appareil
  rooms.js      Codes stables et espaces par appareil
  devices.js    Appareils appairés
  pairing.js    Recherche des codes et liens d’appairage
  files.js      Réception, stockage et envoi de fichiers
  events.js     Mise à jour en direct
  network.js    Adresses réseau et URLs publiques
  store.js      Écriture JSON atomique
public/
  index.html    Interface fonctionnelle
  styles.css    Styles
  app.js        Logique de l’appareil et empreinte stable
test/
  transfer.test.js
```
