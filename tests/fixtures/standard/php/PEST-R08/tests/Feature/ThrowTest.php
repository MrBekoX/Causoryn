<?php

if (! extension_loaded('json')) {
    throw new RuntimeException('no json');
}

test('after the throw guard', function () {
    expect(true)->toBeTrue();
});

