<?php

namespace Tests\Unit;

use App\Calc;
use Tests\TestCase;

final class ExampleTest extends TestCase
{
    public function test_the_application_returns_a_successful_response(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
