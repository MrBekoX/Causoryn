<?php

describe('group', function () {
    it('first nested', function () {
        expect(true)->toBeTrue();
    });

    if (! extension_loaded('xyz_not_loaded')) {
        return;
    }

    it('second nested', function () {
        expect(true)->toBeTrue();
    });

});

