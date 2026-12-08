<?php

use App\Calc;

describe('Calc', function () {
    it('adds', function () {
        expect(Calc::add(1, 2))->toBe(3);
    });
    it('adds zero', function () {
        expect(Calc::add(1, 0))->toBe(1);
    });
});
