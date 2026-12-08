<?php

use function Pest\Laravel\get;

test('adds up')->expect(1 + 1)->toBe(2);

it('has a dataset', function (int $n) {
    expect($n)->toBeInt();
})->with([1, 2]);

it('is skipped')->skip('later')->expect(true)->toBeTrue();

describe('the group', function () {
    it('nested works', function () {
        expect(true)->toBeTrue();
    });

    test('nested test', function () {
        expect(true)->toBeTrue();
    })->group('nested');
});

it('has a "quoted" name', function () {
    expect(true)->toBeTrue();
})->todo();
