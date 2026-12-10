<?php

describe('group', function () {
    if (! extension_loaded('json')) {
        return;
    }

    it('nested after the guard', function () {
        expect(true)->toBeTrue();
    });

});

