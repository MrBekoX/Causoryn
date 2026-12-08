<?php

namespace Tests\Unit;

use App\Calc;
use Symfony\Bundle\FrameworkBundle\Test\WebTestCase;

final class PageWebTest extends WebTestCase
{
    public function testPage(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
