export default function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const { operations } = req.body || {};

  if (!Array.isArray(operations)) {
    return res.status(400).json({ error: 'Formato de operaciones inválido' });
  }

  return res.status(200).json({
    status: 'synced',
    processedCount: operations.length,
    serverTimestamp: new Date().toISOString()
  });
}