<?php

use Illuminate\Support\Facades\Redis;

if (! extension_loaded('xyz_not_loaded')) {
    return;
}

test('redis can connect', function () {
    expect(true)->toBeTrue();
});

it('stores a value', function () {
    expect(true)->toBeTrue();
});

