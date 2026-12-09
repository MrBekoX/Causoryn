<?php

describe('group', function () {
    if (! extension_loaded('xyz_not_loaded')) {
        return;
    }

    it('nested after the return', function () {
        expect(true)->toBeTrue();
    });

});

test('plain after the describe', function () {
    expect(true)->toBeTrue();
});

