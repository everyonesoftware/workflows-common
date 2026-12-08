import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

const read = name => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('Android Common package credentials reach only the trusted signed Android build step', () => {
    const build = read('build-android-v1.yml');
    const signedStep = build.split('      - name: Run caller build with signing credentials')[1].split('\n      - ')[0];
    assert.match(signedStep, /if: inputs\.signing-enabled && \(github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'\)/);
    assert.match(signedStep, /ANDROID_COMMON_MAVEN_TOKEN: \$\{\{ secrets\.android-common-maven-token \}\}/);
    assert.equal((build.match(/secrets\.android-common-maven-token/g) ?? []).length, 1);
    assert.match(signedStep, /ANDROID_COMMON_MAVEN_MIRROR: \$\{\{ inputs\.android-common-maven-mirror \}\}/);
    assert.equal((build.match(/ANDROID_COMMON_MAVEN_MIRROR:/g) ?? []).length, 1);
    const release = read('release-v1.yml');
    const platforms = ['android', 'android-tv'];
    for (const platform of platforms) {
        const job = release.split(`\n  ${platform}:\n`)[1].split(/\n  [\w-]+:/)[0];
        assert.match(job, /if: github\.event_name != 'pull_request'/);
        assert.match(job, /signing-enabled: true/);
        assert.match(job, /android-common-maven-token: \$\{\{ secrets\.android-common-maven-token \}\}/);
        assert.match(job, /android-common-maven-user: \$\{\{ inputs\.android-common-maven-user \}\}/);
        assert.match(job, /android-common-maven-mirror: \$\{\{ inputs\.android-common-maven-mirror \}\}/);
    }
    assert.equal((release.match(/secrets\.android-common-maven-token/g) ?? []).length, platforms.length);
    assert.equal((release.match(/inputs\.android-common-maven-mirror/g) ?? []).length, platforms.length);
});
