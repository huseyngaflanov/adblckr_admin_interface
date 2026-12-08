import { initializeApp, applicationDefault, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const PROJECT_ID = 'adblker';

function initFirebase() {
    if (getApps().length > 0) return;

    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
        const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
        initializeApp({
            credential: cert(serviceAccount),
            projectId: PROJECT_ID,
        });
        return;
    }

    initializeApp({
        credential: applicationDefault(),
        projectId: PROJECT_ID,
    });
}

initFirebase();

export const db = getFirestore();