const admin = require('firebase-admin');

const email = process.argv[2];
if (!email) {
  console.error('Usage: node scripts/set-admin-claim.js you@example.com');
  process.exit(1);
}

let serviceAccount;
try {
  serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
    ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
    : require('../serviceAccountKey.json');
} catch (e) {
  console.error('Set FIREBASE_SERVICE_ACCOUNT or add serviceAccountKey.json in the project root');
  process.exit(1);
}

admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });

(async () => {
  try {
    const user = await admin.auth().getUserByEmail(email);
    await admin.auth().setCustomUserClaims(user.uid, { admin: true });
    console.log('Admin claim granted to', email);
    console.log('Ask the user to sign out and sign in again.');
  } catch (e) {
    console.error('Failed:', e.message);
    process.exit(1);
  }
})();
