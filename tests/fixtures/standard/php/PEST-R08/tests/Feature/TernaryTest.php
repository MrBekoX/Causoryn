<?php

extension_loaded('json') ? null : exit;

test('after the ternary guard', function () {
    expect(true)->toBeTrue();
});

