const {
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle,
  StringSelectMenuBuilder, MessageFlags
} = require('discord.js');
const c = require('./lib/core');

const PREFIX = process.env.PREFIX || '+';

function panel() {
  const embed = new EmbedBuilder()
    .setTitle('Vérification Snapchat+')
    .setColor(0x3498db)
    .setDescription([
      'Clique sur **Se vérifier** pour lancer ta demande.',
      '',
      '**Prépare :** pseudo Snapchat, numéro (Orange, SFR, Bouygues), durée.',
      'Une seule demande par numéro.'
    ].join('\n'));
  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('verif:panel').setLabel('Se vérifier').setStyle(ButtonStyle.Success)
    )]
  };
}

function modal() {
  const short = (id, label, extra = {}) =>
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId(id).setLabel(label)
        .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(extra.max ?? 30)
        .setMinLength(extra.min ?? 3)
        .setPlaceholder(extra.ph ?? '')
    );
  return new ModalBuilder().setCustomId('verif:create').setTitle('Vérification Snapchat+')
    .addComponents(
      short('snap', 'Nom d’utilisateur Snapchat'),
      short('phone', 'Numéro de téléphone', { min: 9, max: 20, ph: '06 12 34 56 78' }),
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId('duration')
          .setPlaceholder('Durée')
          .addOptions(
            { label: '3 mois', value: '3' },
            { label: '6 mois', value: '6' },
            { label: '12 mois', value: '12' }
          )
      )
    );
}

function codeModal(id) {
  return new ModalBuilder().setCustomId(`modalcode:${id}`).setTitle('Saisie du code')
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('code').setLabel('Code à 4 chiffres')
        .setStyle(TextInputStyle.Short).setMinLength(4).setMaxLength(4).setRequired(true)
    ));
}

module.exports = function attachBot(client) {
  client.on('interactionCreate', async (i) => {
    const deny = (m) => i.reply({ content: m, flags: MessageFlags.Ephemeral });
    const staff = () => !!i.member?.roles?.cache?.has(c.STAFF_ROLE_ID);

    if (i.isModalSubmit() && i.customId === 'verif:create') {
      const built = c.buildEntry({
        snap: i.fields.getTextInputValue('snap'),
        phone: i.fields.getTextInputValue('phone'),
        duration: i.fields.getStringSelectValues('duration')[0],
        userId: i.user.id
      });
      if (built.error) return deny(built.error);

      const existing = c.activeByPhone(built.phone);
      if (existing) return deny(`Déjà inscrit sous **#${existing.id.slice(0, 6)}**.`);

      if (c.locks.has(built.phone)) return deny('Demande déjà en cours pour ce numéro.');
      c.locks.add(built.phone);
      try { await c.publish(built.entry); }
      catch (err) { console.error(err.message); delete c.db[built.entry.id]; return deny('Service indisponible.'); }
      finally { c.locks.delete(built.phone); }

      return i.reply({ content: `Demande **#${built.entry.id.slice(0, 6)}** enregistrée.`, flags: MessageFlags.Ephemeral });
    }

    if (i.isModalSubmit() && i.customId.startsWith('modalcode:')) {
      if (!staff()) return deny('Réservé au staff.');
      const e = c.get(i.customId.split(':')[1]);
      if (!e || e.status !== 'code_sent') return deny('Saisie impossible.');
      const code = i.fields.getTextInputValue('code').replace(/\D/g, '');
      if (!c.CODE_RE.test(code)) return deny('Code invalide.');
      e.code = code; e.status = 'review'; e.attempts = (e.attempts || 0) + 1;
      c.log(e, i.user.tag, 'code_saisi');
      await c.save(); await c.syncMessage(e);
      return i.reply({ content: 'Code enregistré.', flags: MessageFlags.Ephemeral });
    }

    if (!i.isButton()) return;
    const [action, id] = i.customId.split(':');
    if (action === 'verif') return i.showModal(modal());

    if (!staff()) return deny('Réservé au staff.');
    const e = c.get(id);
    if (!e) return deny('Introuvable.');
    if (action === 'code') {
      if (e.status !== 'code_sent') return deny('Saisie impossible.');
      return i.showModal(codeModal(e.id));
    }

    const map = {
      sent: ['pending', 'code_sent'],
      ok: ['review', 'validated'],
      retry: ['review', 'code_sent'],
      refuse: [['pending', 'code_sent', 'review'], 'refused']
    };
    const rule = map[action];
    if (!rule) return deny('Action inconnue.');
    const from = Array.isArray(rule[0]) ? rule[0] : [rule[0]];
    if (!from.includes(e.status)) return deny('Action impossible dans cet état.');

    e.status = rule[1];
    if (action === 'retry') e.code = null;
    c.log(e, i.user.tag, action);
    await c.save(); await c.syncMessage(e);
    await i.update(c.render(e));

    if (e.status === 'validated') c.dm(e, `#${e.id.slice(0, 6)} validée.`);
    else if (e.status === 'refused') c.dm(e, `#${e.id.slice(0, 6)} refusée.`);
    else if (e.status === 'code_sent' && action === 'sent') c.dm(e, `Un code t’a été envoyé pour #${e.id.slice(0, 6)}.`);
  });

  client.on('messageCreate', async (m) => {
    if (m.author.bot || !m.content.startsWith(PREFIX)) return;
    const [cmd] = m.content.slice(PREFIX.length).trim().split(/\s+/);
    if (cmd.toLowerCase() !== 'verif') return;
    if (!m.member?.roles?.cache?.has(c.STAFF_ROLE_ID)) return m.reply('Réservé au staff.');
    await m.channel.send(panel());
    await m.reply('Panel publié.');
  });
};