# Senderz

Senderz transfère des fichiers entre les appareils d’un même espace : ordinateur, téléphone, tablette. Tous les appareils sont égaux : chacun peut envoyer, recevoir, inviter et rejoindre un autre appareil.

Il peut tourner localement sur le PC ou sur Render pour être accessible hors du réseau local.

## Utilisation

```powershell
npm install
npm start
```

1. Ouvre `http://localhost:4790` sur un appareil : l’écran d’appairage s’affiche par défaut, avec le code à 6 chiffres, le QR code et le lien de connexion de cet appareil.
2. Sur un autre appareil, ouvre la même adresse puis saisis le code affiché, ou ouvre directement le lien ou le QR code.
3. L’espace s’ouvre sur les deux appareils dès que la connexion est établie. Tous les appareils de l’espace voient le même écran.
4. Depuis n’importe quel appareil, choisis un destinataire ou **Tous les appareils**, puis envoie des fichiers.
5. Les fichiers sont d’abord importés sur le serveur. Une fois l’import terminé, ils apparaissent sur les appareils destinataires et restent téléchargeables même si l’appareil envoyeur se déconnecte ou quitte l’espace. Sur ordinateur, ils sont téléchargés automatiquement. Sur iPhone, utilise le bouton **Dans Photos** / **Dans Fichiers** ou **Tout enregistrer** pour ouvrir le partage système.

Le code, le lien et le QR code restent stables tant qu’au moins un appareil de l’espace garde l’application ouverte. Ils sont renouvelés quelque temps après la fermeture du dernier appareil, sans révoquer les appareils déjà connectés.

Le bouton **Quitter l’espace** supprime l’appareil de l’espace et revient à l’écran d’appairage.

## Fonctionnalités

- Appareils égaux : aucun rôle hôte, tout le monde peut envoyer et recevoir.
- Un code à 6 chiffres, un lien et un QR code par espace.
- Espaces isolés : les appareils et les fichiers d’un espace ne sont pas visibles dans un autre.
- Appairage par code, lien ou QR code.
- Envoi vers tous les appareils ou vers un appareil précis.
- Import vers le stockage serveur en octets bruts, sans compression ni conversion, puis téléchargement par les destinataires.
- Livraison indépendante de l’envoyeur une fois l’import terminé : le destinataire peut télécharger le fichier même si l’envoyeur s’est déconnecté ou a quitté l’espace.
- Un import interrompu ne laisse aucun fichier partiel visible ni téléchargeable.
- Mise à jour en direct via Server-Sent Events.
- Téléchargement automatique sur ordinateur ; partage système sur iPhone.
- Protection contre les chemins `../` et les noms de fichiers dangereux.

## Configuration

Les variables sont lues dans l’environnement du processus :

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `SENDERZ_PORT` | `4790` ou `PORT` | Port HTTP |
| `SENDERZ_HTTPS_PORT` | `4791` (`PORT + 1`) | Port HTTPS pour la caméra directe |
| `SENDERZ_HOST` | `0.0.0.0` | Interface d’écoute |
| `SENDERZ_DATA` | `./data` | Appareils, codes et fichiers stockés |
| `SENDERZ_PUBLIC_URL` | — | URL publique derrière un tunnel |
| `SENDERZ_MAX_FILE_SIZE` | `20 Go` | Taille maximale d’un fichier |
| `SENDERZ_ROOM_CLOSE_ROTATION_DELAY_MS` | `5000` | Délai avant de renouveler le code après le départ du dernier appareil |
| `SENDERZ_TURN_URL` | — | URL(s) TURN séparées par des virgules, pour le P2P derrière un NAT strict |
| `SENDERZ_TURN_USERNAME` | — | Identifiant TURN |
| `SENDERZ_TURN_CREDENTIAL` | — | Mot de passe TURN |

Les fichiers reçus sont stockés dans `SENDERZ_DATA/outbox`.

`.env` n’est pas chargé automatiquement. Définis les variables dans le terminal ou dans le service qui démarre Senderz.

## Déploiement Render

Le dépôt contient `Dockerfile` et `render.yaml`.

1. Déploie le service Render.
2. Laisse Render fournir `PORT`.
3. Ouvre l’URL Render sur le premier appareil.
4. Sur un autre appareil, ouvre la même URL puis saisis le code affiché ou ouvre le lien ou le QR code. L’espace s’ouvre dès que les deux appareils sont connectés.

Le disque Render est éphémère : les appareils, les codes et les fichiers stockés sont perdus au redémarrage du service. Les fichiers déjà téléchargés sur les appareils restent intacts.

Comme chaque appareil peut créer son propre espace, ne partage l’URL Render qu’avec des personnes de confiance.

## Accès local hors du réseau

Pour éviter Render, expose le serveur local avec un tunnel :

```powershell
cloudflared tunnel --url http://localhost:4790
```

Renseigne l’URL du tunnel dans le champ **Adresse publique** de l’interface, puis le lien et le QR code sont mis à jour.

## Caméra directe pour scanner un QR code

Le navigateur du téléphone n’autorise la caméra (`getUserMedia`) qu’en HTTPS. Senderz démarre donc automatiquement un serveur HTTPS local sur le port `4791` (`SENDERZ_HTTPS_PORT`) avec un certificat local auto-signé (stocké dans `SENDERZ_DATA/tls`).

Sur le téléphone :

1. Ouvre Senderz en HTTP, touche **Scanner un QR code**, puis **Activer la caméra en HTTPS**.
2. Accepte l’avertissement de sécurité : iPhone → **Afficher les détails** → **visiter ce site** ; Android → **Avancé** → **Continuer**.
3. De retour sur Senderz en HTTPS, touche **Scanner un QR code**, autorise la caméra et vise le QR code de l’autre appareil.

Aucun certificat n’est à installer. Si tu veux supprimer l’avertissement du navigateur, tu peux installer optionnellement le certificat local téléchargeable sur `/ca.crt` (Senderz Local CA) et activer sa confiance totale.

## Tests

```powershell
npm test
```

Les tests couvrent la création d’espace, l’appairage, l’isolation des espaces, les transferts dans les deux sens, les envois ciblés, la progression en direct, la persistance après déconnexion de l’envoyeur, le rejet des imports interrompus, la rotation du code et les chemins dangereux.

## Structure

```text
Dockerfile      Image Render
render.yaml     Configuration du service Render
server/
  index.js      Démarrage du serveur
  app.js        Routes HTTP et API
  config.js     Ports et dossiers
  auth.js       Authentification des appareils
  rooms.js      Codes, liens et espaces
  devices.js    Appareils enregistrés
  pairing.js    Recherche des codes et liens d’appairage
  files.js      Réception, stockage et téléchargement des fichiers
  events.js     Mise à jour en direct et rotation des codes
  network.js    Adresses réseau et URLs publiques
  store.js      Écriture JSON atomique
public/
  index.html    Interface partagée
  styles.css    Styles
  app.js        Logique de l’appareil
test/
  transfer.test.js
  pairing-rotation.test.js
```
