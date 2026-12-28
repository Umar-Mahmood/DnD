// Dice: server-side rolling (crypto RNG). Results are posted to chat so
// everyone sees the same, untamperable outcome.

import { rollDice } from './parser.js';

export function register({ rooms, services, validate }) {
  services.dice = {
    /** Roll an expression; throws DiceError (a UserError) on bad input. */
    roll: (expression) => rollDice(expression),
  };

  rooms.on('dice:roll', { rate: 5 }, ({ room, player, data }) => {
    const expression = validate.cleanString(data.expression, { max: 120, field: 'dice expression' });
    const label = validate.cleanString(data.label, { max: 80, allowEmpty: true });
    const roll = rollDice(expression);

    if (services.chat) {
      const message = services.chat.post(room.code, { kind: 'roll', author: player, text: label, roll });
      return { roll, messageId: message.id };
    }
    // Chat module absent: still broadcast the result.
    rooms.emit(room.code, 'dice:rolled', { author: player, label, roll, ts: Date.now() });
    return { roll };
  });
}
