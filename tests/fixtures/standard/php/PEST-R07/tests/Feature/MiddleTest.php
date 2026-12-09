<?php

test('before the guard', function () {
    expect(true)->toBeTrue();
});

if (! extension_loaded('xyz_not_loaded')) {
    return;
}

test('after the guard', function () {
    expect(true)->toBeTrue();
});

it('also after the guard', function () {
    expect(true)->toBeTrue();
});

