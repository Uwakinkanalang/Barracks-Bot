import gcreate from './gcreate.js';
import gdelete from './gdelete.js';
import gend from './gend.js';
import greroll from './greroll.js';

const handlers = { create: gcreate, delete: gdelete, end: gend, reroll: greroll };
const subcommands = Object.entries(handlers).map(([name, command]) => {
    const source = command.data.toJSON();
    return {
        type: 1,
        name,
        description: source.description,
        ...(source.options?.length ? { options: source.options } : {}),
    };
});

const payload = {
    name: 'giveaway',
    description: 'Create and manage server giveaways.',
    options: subcommands,
};

export default {
    data: {
        name: payload.name,
        toJSON: () => payload,
    },
    category: 'Giveaway',
    async execute(interaction, guildConfig, client) {
        const subcommand = interaction.options.getSubcommand();
        const handler = handlers[subcommand];
        if (!handler) throw new Error(`Unknown giveaway subcommand: ${subcommand}`);
        return handler.execute(interaction, guildConfig, client);
    },
};
