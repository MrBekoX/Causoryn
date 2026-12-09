<?php

extension_loaded('json') or exit;

test('after the bare exit guard', function () {
    expect(true)->toBeTrue();
});

