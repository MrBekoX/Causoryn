<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/trail/')]
final class TrailController extends AbstractController
{
    #[Route('/b')]
    public function b(): Response
    {
        return new Response('b');
    }
}
