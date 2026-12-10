<?php

if (! extension_loaded('json')) {
    return;
}

test('after the return guard', function () {
    expect(true)->toBeTrue();
});

