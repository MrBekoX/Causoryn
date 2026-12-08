<?php

use App\Http\Controllers\BController;
use Illuminate\Support\Facades\Route;

if (! config('app.debug')) {
    return;
}

Route::get('/_debug/mail', [BController::class, 'index']);
