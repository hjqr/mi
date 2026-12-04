# Snapchat+ gratuit — validation manuelle par le staff (Discord)

## Flux
0. Choix de la durée (3/6/12 mois).
1. Le participant saisit son nom d'utilisateur Snapchat et son numéro → message dans le salon staff avec boutons.
2. Staff envoie le code au numéro, puis clique **📨 Code envoyé** → le site affiche le champ code.
3. Le participant saisit le code → le message passe en "à vérifier".
4. Staff clique **✅ Valider**, **🔁 Mauvais code** (le participant peut ressaisir) ou **Refuser**.
Le site se met à jour automatiquement (polling).

## Installation
1. discord.com/developers → New Application → Bot → copier le token. Inviter le bot avec la permission "Envoyer des messages" + "Intégrer des liens" (scope `bot`).
2. Mode développeur Discord → copier l'ID du salon staff (CHANNEL_ID) et du rôle staff (STAFF_ROLE_ID).
3. `cp .env.example .env` puis remplir.
4. `npm install && npm start` → http://localhost:3000

## Render
Build `npm install`, start `npm start`, variables d'env du .env.
Attention : le disque Render gratuit est éphémère → data.json est perdu à chaque redéploiement. Ajoute un disque persistant ou passe le stockage sur Firebase.
