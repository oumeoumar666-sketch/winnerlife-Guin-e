/* Script local de test : crée deux pilotes avec solde. À supprimer après usage. */
const { Client } = require('pg');

async function main() {
  const client = new Client({
    connectionString: process.env.DATABASE_URL || process.env.POSTGRES_URL,
  });
  await client.connect();
  try {
    const users = [
      ['user_test_1', '620000001', 'Pilote Test 1', 'test-token-1'],
      ['user_test_2', '620000002', 'Pilote Test 2', 'test-token-2'],
    ];
    for (const [id, phone, name, token] of users) {
      await client.query(
        `insert into users (id, phone, display_name, auth_token)
         values ($1, $2, $3, $4)
         on conflict (id) do update set phone = excluded.phone,
           display_name = excluded.display_name, auth_token = excluded.auth_token`,
        [id, phone, name, token],
      );
      await client.query(
        `insert into wallets (user_id, balance_gnf) values ($1, 50000)
         on conflict (user_id) do update set balance_gnf = 50000, updated_at = now()`,
        [id],
      );
    }
    console.log('SEED OK');
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error('SEED ERR', error.message);
  process.exit(1);
});
