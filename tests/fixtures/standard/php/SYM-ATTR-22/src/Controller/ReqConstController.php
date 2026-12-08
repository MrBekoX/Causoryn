<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;
use Symfony\Component\Routing\Requirement\Requirement;

final class ReqConstController extends AbstractController
{
    #[Route('/item/{id}', name: 'item', requirements: ['id' => Requirement::DIGITS], methods: ['GET'])]
    public function a(int $id): Response
    {
        return new Response('a');
    }

    #[Route('/uuid/{id}', requirements: ['id' => Requirement::UUID_V4])]
    public function b(string $id): Response
    {
        return new Response('b');
    }
}
