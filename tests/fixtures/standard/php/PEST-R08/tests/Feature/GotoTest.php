<?php

if (extension_loaded('json')) {
    goto done;
}

test('jumped over', function () {
    expect(true)->toBeTrue();
});

done:

test('after the label', function () {
    expect(true)->toBeTrue();
});

