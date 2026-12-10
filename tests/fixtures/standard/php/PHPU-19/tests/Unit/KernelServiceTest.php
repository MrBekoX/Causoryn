<?php

namespace Tests\Unit;

use App\Calc;
use Symfony\Bundle\FrameworkBundle\Test\KernelTestCase;

final class KernelServiceTest extends KernelTestCase
{
    public function testService(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
