<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/blog')]
final class PrefixedController extends AbstractController
{
    #[Route('list')]
    public function b(): Response
    {
        return new Response('b');
    }
}
