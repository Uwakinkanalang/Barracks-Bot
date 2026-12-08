import create from './gcreate.js';
import remove from './gdelete.js';
import end from './gend.js';
import reroll from './greroll.js';

const handlers = { create, delete: remove, end, reroll };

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
    description: 'Manages server giveaways.',
    options: subcommands,
    default_member_permissions: '32',
    dm_permission: false,
};

export default {
    data: {
        name: 'giveaway',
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
