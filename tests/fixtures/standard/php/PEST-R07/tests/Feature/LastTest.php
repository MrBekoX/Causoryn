<?php

test('one', function () {
    expect(true)->toBeTrue();
});

it('two', function () {
    expect(true)->toBeTrue();
});

if (! extension_loaded('xyz_not_loaded')) {
    return;
}

