<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

#[Route('/guarded')]
final class GuardedChild extends GuardedBase
{
}
