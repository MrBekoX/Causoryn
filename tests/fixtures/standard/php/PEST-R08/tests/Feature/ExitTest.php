<?php

if (! extension_loaded('json')) {
    exit(1);
}

test('after the exit guard', function () {
    expect(true)->toBeTrue();
});

