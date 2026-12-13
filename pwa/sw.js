/**
 * @fileoverview Service Worker pour la PWA Check Anime & Scans Mobile.
 * Stratégie Network-First avec repli cache hors-ligne et versioning horodaté.
 */

// Source de vérité globale pour la version
importScripts('./version.js');

const CACHE_NAME = `check-scans-v${self.APP_VERSION}`;

const APP_SHELL = [
    './',
    './index.html',
    './app.css',
    './app.js',
    './version.js',
    './manifest.json',
    './icons/favicon16.png',
    './icons/favicon48.png',
    './icons/favicon128.png',
    './icons/favicon500.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => {
            return Promise.all(
                APP_SHELL.map((url) => {
                    return fetch(url, { cache: 'reload' }).then((res) => {
                        if (!res.ok) throw new Error(`HTTP ${res.status} pour ${url}`);
                        return res.clone().blob().then((body) => {
                            if (body.size === 0) throw new Error(`Fichier vide pour ${url}`);
                            return cache.put(url, res);
                        });
                    });
                })
            );
        }).then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => {
            return Promise.all(
                keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
            );
        }).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    // Ne jamais intercepter les requêtes directes à l'API GitHub, les URLs brutes ni le streaming audio
    if (
        url.hostname.includes('api.github.com') ||
        url.hostname.includes('githubusercontent.com') ||
        url.hostname.includes('github.com') ||
        event.request.destination === 'audio' ||
        url.pathname.endsWith('.mp3')
    ) {
        return;
    }

    // Seules les requêtes GET sont gérées (le cache ne gère pas POST/PUT, etc.)
    if (event.request.method !== 'GET') {
        return;
    }

    // Stratégie Network-First : réseau en priorité (revalidation forcée), mise en cache des réponses saines, repli hors-ligne
    event.respondWith(
        fetch(event.request, { cache: 'no-cache' })
            .then(async (networkResponse) => {
                if (!networkResponse || networkResponse.type !== 'basic') {
                    return networkResponse;
                }
                if (networkResponse.status === 200) {
                    // Une réponse 200 vide est un déploiement corrompu : on la traite comme une erreur réseau
                    const body = await networkResponse.clone().blob();
                    if (body.size === 0) {
                        throw new Error(`Réponse vide pour ${url.pathname}`);
                    }
                    event.waitUntil(
                        caches.open(CACHE_NAME)
                            .then((cache) => cache.put(event.request, networkResponse.clone()))
                            .catch(() => {})
                    );
                }
                return networkResponse;
            })
            .catch(() => {
                return caches.match(event.request).then((cachedResponse) => {
                    if (cachedResponse) {
                        return cachedResponse;
                    }
                    if (event.request.mode === 'navigate') {
                        return caches.match('./index.html').then((shell) => shell || Response.error());
                    }
                    return Response.error();
                });
            })
    );
});

// Écouteur de notification Push Cloud
self.addEventListener('push', (event) => {
    let payload = {};
    try {
        payload = event.data ? event.data.json() : {};
    } catch {
        payload = {
            title: 'Check Anime & Scans',
            body: event.data ? event.data.text() : 'Nouveau chapitre disponible !'
        };
    }

    const title = payload.title || 'Check Anime & Scans';
    const scanUrl = payload.url || '';
    const options = {
        body: payload.body || 'Une nouvelle sortie a été détectée.',
        icon: './icons/favicon128.png',
        badge: './icons/favicon48.png',
        vibrate: [100, 50, 100],
        data: {
            url: scanUrl || './'
        },
        actions: scanUrl ? [
            {
                action: 'read_scan',
                title: 'Lire le scan'
            },
            {
                action: 'open_app',
                title: 'Ouvrir l’app'
            }
        ] : []
    };

    const showPromise = self.registration.showNotification(title, options);
    const badgePromise = ('setAppBadge' in self.navigator)
        ? self.navigator.setAppBadge().catch(() => {})
        : Promise.resolve();

    event.waitUntil(Promise.all([showPromise, badgePromise]));
});

// Gestion du clic sur la notification et ses boutons d'action
self.addEventListener('notificationclick', (event) => {
    event.notification.close();

    if ('clearAppBadge' in self.navigator) {
        self.navigator.clearAppBadge().catch(() => {});
    }

    const action = event.action;
    const scanUrl = event.notification.data?.url;

    // Action "Lire le scan" : ouvre directement le site de lecture
    if (action === 'read_scan' && scanUrl && scanUrl !== './') {
        event.waitUntil(
            clients.openWindow ? clients.openWindow(scanUrl) : Promise.resolve()
        );
        return;
    }

    // Action par défaut ou "Ouvrir l'app" : focalise la PWA ou ouvre index.html
    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
            for (const client of clientList) {
                if ('focus' in client) {
                    return client.focus();
                }
            }
            if (clients.openWindow) {
                return clients.openWindow('./');
            }
        })
    );
});

// Écouteur Background Sync pour traiter automatiquement la file d'attente dès le retour du réseau
self.addEventListener('sync', (event) => {
    if (event.tag === 'sync-gist-queue') {
        event.waitUntil(
            self.clients.matchAll({ type: 'window' }).then((clientList) => {
                clientList.forEach((client) => {
                    client.postMessage({ action: 'processPendingSyncQueue' });
                });
            })
        );
    }
});
