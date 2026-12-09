<?php

uses()->group('redis');

beforeEach(function () {
    $this->value = 1;
});

dataset('numbers', [1, 2]);

function helper(): int
{
    return 1;
}

class Helper
{
    public function run(): int
    {
        throw new RuntimeException('no');
    }
}

$maker = static function () {
    exit;
};

$arrow = fn () => throw new RuntimeException('no');

test('leaves its own closure', function () {
    if (! extension_loaded('json')) {
        return;
    }
    expect(true)->toBeTrue();
});

test('after the bodies', function () {
    expect(true)->toBeTrue();
});

describe('group', function () {
    it('nested', function () {
        expect(true)->toBeTrue();
    });

    $own = function () {
        return 1;
    };

    it('nested after a closure', function () {
        expect(true)->toBeTrue();
    });

});

