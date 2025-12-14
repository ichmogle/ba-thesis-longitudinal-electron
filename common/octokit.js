require('dotenv').config();
const { Octokit } = require('@octokit/rest');
const { throttling } = require('@octokit/plugin-throttling');

const MyOctokit = Octokit.plugin(throttling);

const octokit = new MyOctokit({
    auth: process.env.GITHUB_AUTH_TOKEN,
    throttle: {
        onRateLimit: (retryAfter, options) => {
            octokit.log.warn(
                `Request quota exhausted for request ${options.method} ${options.url}`,
            );

            // Retry twice after hitting a rate limit error, then give up
            if (options.request.retryCount <= 2) {
                console.log(`Retrying after ${retryAfter} seconds!`);
                return true;
            }
        },
        onSecondaryRateLimit: (retryAfter, options, octokit) => {
            // does not retry, only logs a warning
            octokit.log.warn(
                `Secondary quota detected for request ${options.method} ${options.url}`,
            );
        },
    },
});

const rateLimitCheck = async () => {
    // Check if requests are authenticated
    try {
        const user = await octokit.rest.users.getAuthenticated();
        console.log('Authenticated as:', user.data.login);
    } catch (error) {
        if (error.status === 401) {
            console.error('Authentication failed. Please check your token.');
        } else {
            console.error('Error checking authentication:', error);
        }
    }

    // Check the current rate limit status
    const rateLimit = await octokit.rest.rateLimit.get();

    console.log('Remaining requests:', rateLimit.data.resources.core.remaining);
    console.log('Reset time:', Date(rateLimit.data.resources.core.reset * 1000));
};

module.exports = {
    octokit,
    rateLimitCheck
};