<?php

extension_loaded('json') or die('no json');

test('after the die guard', function () {
    expect(true)->toBeTrue();
});

