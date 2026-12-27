/**
 * Minimal file-based controller so the demo also proves the
 * controllersPath wiring. The interesting routes (db health) come from
 * the plugin itself via ctx.registerController.
 */
export default {
  route: '/demo',
  handlers: [
    {
      method: 'get',
      path: '/ping',
      secure: false,
      handler: (_req, res) => {
        res.json({ pong: true });
      },
    },
  ],
};
