<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route(path: '/v', methods: ['GET', 'HEAD', 'OPTIONS', 'POST'])]
final class VerbsController extends AbstractController
{
    #[Route('/a', methods: ['GET', 'HEAD', 'OPTIONS'])]
    public function a(): Response
    {
        return new Response('a');
    }
}
