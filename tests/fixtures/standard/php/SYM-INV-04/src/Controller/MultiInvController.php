<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/one', name: 'one')]
#[Route('/two', name: 'two', methods: ['POST'])]
final class MultiInvController extends AbstractController
{
    public function __invoke(): Response
    {
        return new Response('__invoke');
    }
}
