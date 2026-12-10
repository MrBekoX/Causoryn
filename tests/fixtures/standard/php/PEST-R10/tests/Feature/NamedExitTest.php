<?php

function run_helper(bool $exit = true): string
{
    return 'ok';
}

$first = run_helper(exit: false);
$second = run_helper(exit: false);

test('after a named argument called exit', function () {
    expect(true)->toBeTrue();
});

it('registers the next one as well', function () {
    expect(true)->toBeTrue();
});
