<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/site')]
final class ContactController extends AbstractController
{
    #[Route('/contact', methods: ['GET', 'POST'])]
    public function __invoke(): Response
    {
        return new Response('__invoke');
    }
}
