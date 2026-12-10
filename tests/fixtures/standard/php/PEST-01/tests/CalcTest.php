<?php

use App\Calc;

test('adds numbers', function () {
    expect(Calc::add(1, 2))->toBe(3);
});

it('adds zero', function () {
    expect(Calc::add(1, 0))->toBe(1);
});
