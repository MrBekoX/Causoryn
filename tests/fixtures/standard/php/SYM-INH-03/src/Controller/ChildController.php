<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

final class ChildController extends ParentController
{
    #[Route('/b')]
    public function b(): Response
    {
        return new Response('b');
    }
}
