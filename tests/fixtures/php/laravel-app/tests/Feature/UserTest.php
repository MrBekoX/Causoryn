<?php

namespace Tests\Feature;

use App\Calculator;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Test;
use Tests\TestCase;

final class UserTest extends TestCase
{
    protected function setUp(): void
    {
        parent::setUp();
    }

    public function testAdds(): void
    {
        $calculator = new Calculator();
        Calculator::zero();
    }

    #[Test]
    public function subtracts(): void
    {
        Calculator::zero();
    }

    /**
     * @test
     */
    public function legacyMarked(): void
    {
        Calculator::zero();
    }

    #[DataProvider('pairs')]
    public function testUsesProvider(int $left): void
    {
    }

    public static function pairs(): array
    {
        return [[1]];
    }

    public function helperIsNotATest(): void
    {
    }

    private function testPrivateIsNotATest(): void
    {
    }

    public static function testStaticIsATest(): void
    {
    }

    public function itWithoutMarker(): void
    {
    }
}
